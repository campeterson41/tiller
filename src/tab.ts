// One browser tab: tracks what the page is doing so Tiller knows when it
// has settled, and reads it into snapshots.

import {
  ASK_BINDING,
  ASK_WORLD,
  REMOVE_BANNER_SOURCE,
  buildBannerScript,
  parseBindingPayload,
  type AskRecord,
  type AskResult,
} from "./ask.ts";
import type { Cdp, CdpSession } from "./cdp.ts";
import { buildSnapshot, RefTable, type AxNode, type FrameAx, type Snapshot } from "./snapshot.ts";

// Runs in an isolated world in every frame. It reports DOM mutations to the
// daemon (throttled) so settling needs no polling. The page cannot see or
// call the binding.
const OBSERVER_SOURCE = `(() => {
  if (globalThis.__tillerOn) return; globalThis.__tillerOn = true;
  let timer = 0, last = 0;
  const ping = () => { try { __tillerPing(''); } catch {} };
  const note = () => {
    const now = performance.now();
    if (now - last > 16) { last = now; ping(); }
    else if (!timer) timer = setTimeout(() => { timer = 0; last = performance.now(); ping(); }, 16);
  };
  try { new MutationObserver(note).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); } catch {}
})();`;

export interface NetEntry {
  id: string;
  method: string;
  url: string;
  type: string;
  status?: number;
  error?: string;
  blocked?: boolean;
  start: number;
  ms?: number;
  mime?: string;
}

export interface ConsoleEntry {
  level: string;
  text: string;
  ts: number;
  url?: string;
}

export interface DialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
  openedAt: number;
}

export interface SettleResult {
  ms: number;
  state: "settled" | "busy" | "timeout" | "dialog";
  pending: string[];
}

export interface SettleOptions {
  timeout?: number;
  /** How long to keep waiting on slow extras once the page is usable. */
  soft?: number;
  quiet?: number;
}

interface FrameSession {
  session: CdpSession;
  targetId: string;
  parentSid: string;
}

export interface TabHost {
  cdp: Cdp;
  /** Origins where mutating requests are refused on the wire. */
  readOnlyPatterns(): string[];
  isReadOnly(url: string): boolean;
}

const QUIET_TYPES = new Set(["WebSocket", "EventSource", "Media", "Ping", "CSPViolationReport", "Preflight", "Prefetch"]);

export class Tab {
  id: string;
  targetId: string;
  session: CdpSession;
  host: TabHost;
  owner = "";
  openerId: string | undefined;
  contextId: string | undefined;
  url = "about:blank";
  title = "";
  mainFrameId: string;
  closed = false;
  createdAt = Date.now();

  refs = new RefTable();
  /** Most recent snapshot built, used to resolve targets. */
  current: Snapshot | null = null;
  /** The snapshot the agent last saw; diffs are relative to it. */
  seen: Snapshot | null = null;
  dirty = true;

  frames = new Map<string, FrameSession>();
  inflight = new Map<string, NetEntry>();
  net: NetEntry[] = [];
  console: ConsoleEntry[] = [];
  events: string[] = [];
  dialog: DialogInfo | null = null;
  #dialogWaiters: (() => void)[] = [];
  #dialogTimer: NodeJS.Timeout | undefined;
  ask: AskRecord | null = null;
  #bannerInjected = false;
  #askWaiters = new Set<(result: AskResult) => void>();

  lastActivity = 0;
  loading = false;
  navPending = 0;
  domReady = true;
  domReadyAt = 0;
  navCount = 0;
  #consoleErrors = 0;
  #fetchEnabled = false;
  /** Set while an approved consequential action runs. */
  allowWrites = false;
  onChange: (() => void) | undefined;

  constructor(id: string, targetId: string, session: CdpSession, host: TabHost) {
    this.id = id;
    this.targetId = targetId;
    this.mainFrameId = targetId;
    this.session = session;
    this.host = host;
  }

  sessionFor(sid: string): CdpSession {
    if (sid === this.session.id) return this.session;
    return this.frames.get(sid)?.session ?? this.session;
  }

  async setup(waiting: boolean): Promise<void> {
    const s = this.session;
    this.#wire(s, true);
    const setup = [
      s.send("Page.enable"),
      s.send("Runtime.enable"),
      s.send("Network.enable"),
      s.send("Log.enable"),
      s.send("Accessibility.enable"),
      s.send("Page.setLifecycleEventsEnabled", { enabled: true }),
      s.send("Emulation.setFocusEmulationEnabled", { enabled: true }),
      s.send("Runtime.addBinding", { name: "__tillerPing", executionContextName: "tiller" }),
      s.send("Runtime.addBinding", { name: ASK_BINDING, executionContextName: ASK_WORLD }),
      s.send("Page.addScriptToEvaluateOnNewDocument", { source: OBSERVER_SOURCE, worldName: "tiller", runImmediately: true }),
      s.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe" }] }),
    ];
    await Promise.all(setup.map((p) => p.catch(() => undefined)));
    await this.applyPolicy();
    if (waiting) await s.send("Runtime.runIfWaitingForDebugger").catch(() => undefined);
    try {
      const tree = await s.send("Page.getFrameTree");
      this.mainFrameId = tree.frameTree.frame.id;
      this.url = tree.frameTree.frame.url || this.url;
    } catch {
      /* tab already gone */
    }
  }

  /** Turn on request interception only for read-only origins. */
  async applyPolicy(): Promise<void> {
    const patterns = this.host.readOnlyPatterns();
    if (!patterns.length) {
      if (this.#fetchEnabled) await this.session.send("Fetch.disable").catch(() => undefined);
      this.#fetchEnabled = false;
      return;
    }
    await this.session
      .send("Fetch.enable", { patterns: patterns.map((urlPattern) => ({ urlPattern, requestStage: "Request" })) })
      .catch(() => undefined);
    this.#fetchEnabled = true;
  }

  attachFrame(session: CdpSession, targetId: string, parentSid: string): void {
    this.frames.set(session.id, { session, targetId, parentSid });
    this.#wire(session, false);
    const setup = [
      session.send("Page.enable"),
      session.send("Runtime.enable"),
      session.send("Network.enable"),
      session.send("Accessibility.enable"),
      session.send("Runtime.addBinding", { name: "__tillerPing", executionContextName: "tiller" }),
      session.send("Page.addScriptToEvaluateOnNewDocument", { source: OBSERVER_SOURCE, worldName: "tiller", runImmediately: true }),
      session.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe" }] }),
    ];
    for (const p of setup) p.catch(() => undefined);
    this.#touch();
  }

  detachFrame(sid: string): void {
    this.frames.delete(sid);
    this.host.cdp.dropSession(sid);
    this.#touch();
  }

  #touch(): void {
    this.lastActivity = performance.now();
    this.dirty = true;
  }

  #wire(s: CdpSession, main: boolean): void {
    s.on("Runtime.bindingCalled", (p) => {
      if (p.name === "__tillerPing") this.#touch();
      else if (main && p.name === ASK_BINDING) this.#onAskBinding(p.payload);
    });
    s.on("Network.requestWillBeSent", (p) => {
      const url: string = p.request?.url ?? "";
      if (url.startsWith("data:") || url.startsWith("blob:")) return;
      const entry: NetEntry = { id: p.requestId, method: p.request.method, url, type: p.type ?? "Other", start: performance.now() };
      // A redirect reuses the request id; close out the previous hop.
      const prior = this.inflight.get(p.requestId);
      if (prior && p.redirectResponse) {
        prior.status = p.redirectResponse.status;
        prior.ms = Math.round(performance.now() - prior.start);
        this.#record(prior);
      }
      this.inflight.set(p.requestId, entry);
      this.lastActivity = performance.now();
    });
    s.on("Network.responseReceived", (p) => {
      const entry = this.inflight.get(p.requestId);
      if (!entry) return;
      entry.status = p.response?.status;
      entry.mime = p.response?.mimeType;
      if (p.type) entry.type = p.type;
    });
    const finish = (p: any, error?: string, blocked?: boolean) => {
      const entry = this.inflight.get(p.requestId);
      if (!entry) return;
      this.inflight.delete(p.requestId);
      entry.ms = Math.round(performance.now() - entry.start);
      if (error) entry.error = error;
      if (blocked) entry.blocked = true;
      this.#record(entry);
      this.lastActivity = performance.now();
    };
    s.on("Network.loadingFinished", (p) => finish(p));
    s.on("Network.loadingFailed", (p) => {
      if (p.canceled) return finish(p, "canceled");
      finish(p, p.errorText || "failed", p.blockedReason != null);
    });
    s.on("Runtime.consoleAPICalled", (p) => {
      const level = p.type === "warning" ? "warn" : p.type;
      if (!["error", "warn", "log", "info", "debug", "assert"].includes(level)) return;
      const text = (p.args ?? [])
        .map((a: any) => (a.value !== undefined ? (typeof a.value === "string" ? a.value : JSON.stringify(a.value)) : (a.description ?? a.unserializableValue ?? a.type)))
        .join(" ");
      this.#console({ level, text, ts: Date.now() });
    });
    s.on("Runtime.exceptionThrown", (p) => {
      const d = p.exceptionDetails ?? {};
      const text = d.exception?.description?.split("\n")[0] ?? d.text ?? "Uncaught exception";
      this.#console({ level: "error", text, ts: Date.now(), url: d.url ? `${d.url}:${d.lineNumber}` : undefined });
    });
    if (!main) return;

    s.on("Log.entryAdded", (p) => {
      const e = p.entry ?? {};
      if (e.level !== "error" && e.level !== "warning") return;
      if (e.source === "network") return; // already reported from the request itself
      this.#console({ level: e.level === "warning" ? "warn" : "error", text: e.text ?? "", ts: Date.now(), url: e.url });
    });
    s.on("Page.lifecycleEvent", (p) => {
      if (p.frameId !== this.mainFrameId) return;
      if (p.name === "init") {
        this.domReady = false;
        this.navPending = 0;
        this.navCount++;
        this.#touch();
      } else if (p.name === "DOMContentLoaded") {
        this.domReady = true;
        this.domReadyAt = performance.now();
        this.#touch();
      } else if (p.name === "load") {
        this.#touch();
      }
    });
    const navStarting = (p: any) => {
      if (p.frameId && p.frameId !== this.mainFrameId) return;
      this.navPending = performance.now();
      this.#touch();
    };
    s.on("Page.frameRequestedNavigation", navStarting);
    s.on("Page.frameScheduledNavigation", navStarting);
    s.on("Page.frameStartedLoading", (p) => {
      if (p.frameId !== this.mainFrameId) return;
      this.loading = true;
      this.#touch();
    });
    s.on("Page.frameStoppedLoading", (p) => {
      if (p.frameId !== this.mainFrameId) return;
      this.loading = false;
      this.navPending = 0;
      this.domReady = true;
      this.#touch();
    });
    s.on("Page.frameNavigated", (p) => {
      if (p.frame?.parentId) return this.#touch();
      this.url = p.frame.url + (p.frame.urlFragment ?? "");
      this.#touch();
      this.onChange?.();
    });
    s.on("Page.navigatedWithinDocument", (p) => {
      if (p.frameId !== this.mainFrameId) return;
      this.url = p.url;
      this.#touch();
      this.onChange?.();
    });
    s.on("Page.javascriptDialogOpening", (p) => this.#onDialog(p));
    s.on("Page.javascriptDialogClosed", () => {
      this.dialog = null;
      clearTimeout(this.#dialogTimer);
    });
    s.on("Fetch.requestPaused", (p) => this.#onPaused(p));
  }

  #record(entry: NetEntry): void {
    this.net.push(entry);
    if (this.net.length > 400) this.net.splice(0, this.net.length - 400);
    const bad = entry.blocked || (entry.status !== undefined && entry.status >= 400) || (entry.error && entry.error !== "canceled");
    if (bad && ["Document", "XHR", "Fetch"].includes(entry.type) && this.events.length < 12) {
      const what = entry.blocked ? "blocked" : entry.status ? String(entry.status) : entry.error;
      this.events.push(`${entry.method} ${shortUrl(entry.url)} → ${what}`);
    }
  }

  #console(entry: ConsoleEntry): void {
    entry.text = entry.text.slice(0, 2000);
    this.console.push(entry);
    if (this.console.length > 300) this.console.splice(0, this.console.length - 300);
    if (entry.level === "error") {
      this.#consoleErrors++;
      if (this.#consoleErrors <= 3) this.events.push(`console error: ${entry.text.slice(0, 200)}`);
    }
  }

  #onPaused(p: any): void {
    const method: string = p.request?.method ?? "GET";
    const url: string = p.request?.url ?? "";
    const mutating = !["GET", "HEAD", "OPTIONS"].includes(method);
    if (mutating && this.host.isReadOnly(url) && !this.allowWrites) {
      this.events.push(`blocked ${method} ${shortUrl(url)} (read-only origin)`);
      this.session.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
      return;
    }
    this.session.send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => undefined);
  }

  #onDialog(p: any): void {
    const info: DialogInfo = { type: p.type, message: p.message ?? "", defaultPrompt: p.defaultPrompt, openedAt: Date.now() };
    if (p.type === "alert" || p.type === "beforeunload") {
      // Nothing to decide: acknowledge and tell the agent what it said.
      this.session.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined);
      if (p.type === "alert") this.events.push(`alert: "${info.message.slice(0, 300)}" (acknowledged)`);
      return;
    }
    this.dialog = info;
    for (const wake of this.#dialogWaiters.splice(0)) wake();
    // A forgotten dialog would freeze the tab for everyone.
    this.#dialogTimer = setTimeout(() => {
      if (this.dialog === info) this.answerDialog(false).catch(() => undefined);
    }, 120_000);
  }

  /** Resolves when the page opens a confirm or prompt dialog. */
  dialogOpened(): { promise: Promise<"dialog">; cancel: () => void } {
    if (this.dialog) return { promise: Promise.resolve("dialog"), cancel: () => undefined };
    let wake!: () => void;
    const promise = new Promise<"dialog">((resolve) => {
      wake = () => resolve("dialog");
    });
    this.#dialogWaiters.push(wake);
    return {
      promise,
      cancel: () => {
        const i = this.#dialogWaiters.indexOf(wake);
        if (i >= 0) this.#dialogWaiters.splice(i, 1);
      },
    };
  }

  async answerDialog(accept: boolean, promptText?: string): Promise<void> {
    if (!this.dialog) throw new Error("No dialog is open.");
    clearTimeout(this.#dialogTimer);
    this.dialog = null;
    await this.session.send("Page.handleJavaScriptDialog", { accept, promptText });
  }

  beginAction(): void {
    this.events = [];
    this.#consoleErrors = 0;
    this.lastActivity = performance.now();
  }

  takeEvents(): string[] {
    const events = this.events;
    if (this.#consoleErrors > 3) events.push(`…and ${this.#consoleErrors - 3} more console errors (tiller console --errors)`);
    this.events = [];
    this.#consoleErrors = 0;
    return events;
  }

  busyRequests(now = performance.now()): NetEntry[] {
    const busy: NetEntry[] = [];
    for (const entry of this.inflight.values()) {
      if (QUIET_TYPES.has(entry.type)) continue;
      const age = now - entry.start;
      if (age > 30_000) {
        this.inflight.delete(entry.id);
        continue;
      }
      // Long-lived requests are polls or streams, not page loading.
      if (age > 2500) continue;
      busy.push(entry);
    }
    return busy;
  }

  /**
   * Wait until the page stops changing. Hard requirement: a navigation in
   * progress has reached DOMContentLoaded. Soft ones (load event, network
   * and DOM quiet) are given a short extra budget, then reported as busy.
   */
  settle(options: SettleOptions = {}): Promise<SettleResult> {
    const timeout = options.timeout ?? 8000;
    const soft = options.soft ?? 1500;
    const quiet = options.quiet ?? 40;
    const start = performance.now();
    return new Promise<SettleResult>((resolve) => {
      let usableAt = 0;
      const tick = () => {
        const now = performance.now();
        const elapsed = now - start;
        const done = (state: SettleResult["state"], pending: string[] = []) => resolve({ ms: Math.round(elapsed), state, pending });
        if (this.closed) return done("settled");
        if (this.dialog) return done("dialog");
        // A navigation that was requested but never committed (a download,
        // a 204) stops counting after a moment.
        const navigating = this.navPending > 0 && now - this.navPending < 3000;
        const hardOk = this.domReady && !navigating;
        if (hardOk) {
          if (!usableAt) usableAt = now;
          const busy = this.busyRequests(now);
          const sinceActivity = now - this.lastActivity;
          if (!this.loading && busy.length === 0 && sinceActivity >= quiet) return done("settled");
          if (now - usableAt >= soft) {
            const pending = busy.slice(0, 3).map((e) => `${e.method} ${shortUrl(e.url)}`);
            if (this.loading) pending.unshift("page still loading");
            if (!pending.length) pending.push("page keeps changing");
            return done("busy", pending);
          }
        } else {
          usableAt = 0;
        }
        if (elapsed >= timeout) {
          return done("timeout", [navigating || !this.domReady ? "navigation did not finish" : "still busy"]);
        }
        setTimeout(tick, 8);
      };
      tick();
    });
  }

  async #collectFrame(session: CdpSession, frameId: string | undefined, depth: number): Promise<FrameAx> {
    const result = await session.send("Accessibility.getFullAXTree", frameId ? { frameId } : {});
    const nodes: AxNode[] = result.nodes ?? [];
    const frames = new Map<number, FrameAx>();
    if (depth < 3) {
      const owners = nodes.filter((n) => !n.ignored && n.backendDOMNodeId && (n.role?.value === "Iframe" || n.role?.value === "IframePresentational")).slice(0, 16);
      await Promise.all(
        owners.map(async (owner) => {
          try {
            const described = await session.send("DOM.describeNode", { backendNodeId: owner.backendDOMNodeId });
            const childId: string | undefined = described.node?.frameId;
            if (!childId) return;
            let remote: FrameSession | undefined;
            for (const frame of this.frames.values()) if (frame.targetId === childId) remote = frame;
            const child = remote ? await this.#collectFrame(remote.session, undefined, depth + 1) : await this.#collectFrame(session, childId, depth + 1);
            frames.set(owner.backendDOMNodeId!, child);
          } catch {
            /* frame went away mid-read */
          }
        }),
      );
    }
    return { sid: session.id, nodes, frames };
  }

  async evalInTillerWorld(expression: string, returnByValue = true): Promise<any> {
    if (this.closed) return undefined;
    const { executionContextId } = await this.session.send("Page.createIsolatedWorld", {
      frameId: this.mainFrameId,
      worldName: ASK_WORLD,
    });
    return this.session.send("Runtime.evaluate", {
      contextId: executionContextId,
      expression,
      returnByValue,
    });
  }

  async refreshTitle(): Promise<string> {
    if (this.closed) return this.title;
    try {
      const reply = await this.session.send("Runtime.evaluate", {
        expression: "document.title",
        returnByValue: true,
      });
      if (typeof reply?.result?.value === "string") {
        this.title = reply.result.value;
      }
    } catch {
      /* keep last known title */
    }
    return this.title;
  }

  #resolveAskWaiters(result: AskResult): void {
    for (const wake of [...this.#askWaiters]) {
      this.#askWaiters.delete(wake);
      wake(result);
    }
  }

  async startAsk(message: string): Promise<AskRecord> {
    if (this.closed) throw new Error("Tab is closed");
    if (this.ask?.status === "pending") {
      this.#resolveAskWaiters({ response: "closed", url: this.url, title: this.title });
    }
    await this.clearAskBanner();
    const id = crypto.randomUUID();
    const record: AskRecord = {
      id,
      message,
      status: "pending",
      createdAt: Date.now(),
    };
    this.ask = record;
    this.#bannerInjected = true;
    const source = buildBannerScript(id, message);
    const added = await this.session.send("Page.addScriptToEvaluateOnNewDocument", {
      source,
      worldName: ASK_WORLD,
      runImmediately: true,
    });
    record.scriptId = added?.identifier;
    // Ensure the banner is mounted immediately on the current document even if
    // runImmediately was skipped by an existing isolated world.
    await this.evalInTillerWorld(source, true).catch(() => undefined);
    return record;
  }

  async clearAskBanner(): Promise<void> {
    const scriptId = this.ask?.scriptId;
    if (this.ask) this.ask.scriptId = undefined;
    if (scriptId && !this.closed) {
      await this.session
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId })
        .catch(() => undefined);
    }
    if (!this.closed && this.#bannerInjected) {
      await this.evalInTillerWorld(REMOVE_BANNER_SOURCE, true).catch(() => undefined);
    }
    this.#bannerInjected = false;
  }

  async cancelAsk(): Promise<void> {
    if (this.ask?.status === "pending") {
      this.ask.status = "closed";
      this.ask.resolvedAt = Date.now();
      this.#resolveAskWaiters({ response: "closed", url: this.url, title: this.title });
    }
    await this.clearAskBanner();
    this.ask = null;
  }

  #onAskBinding(payload: unknown): void {
    const active = this.ask;
    if (!active || active.status !== "pending") return;
    const parsed = parseBindingPayload(payload, active.id);
    if (!parsed) return;
    active.status = parsed.response;
    active.reply = parsed.reply;
    active.resolvedAt = Date.now();
    void this.#finishAsk(active, parsed);
  }

  async #finishAsk(active: AskRecord, parsed: { response: "done" | "cant"; reply?: string }): Promise<void> {
    await this.clearAskBanner().catch(() => undefined);
    await this.refreshTitle().catch(() => undefined);
    const result: AskResult = {
      response: parsed.response,
      ...(parsed.reply ? { reply: parsed.reply } : {}),
      url: this.url,
      title: this.title,
    };
    if (this.ask === active) {
      this.#resolveAskWaiters(result);
    }
  }

  onClosed(): AskResult | undefined {
    const active = this.ask;
    this.#bannerInjected = false;
    if (!active) return undefined;
    if (active.status === "pending") {
      active.status = "closed";
      active.resolvedAt = Date.now();
    }
    const result: AskResult = {
      response: active.status === "done" || active.status === "cant" ? active.status : "closed",
      ...(active.reply ? { reply: active.reply } : {}),
      url: this.url,
      title: this.title,
    };
    this.#resolveAskWaiters(result);
    return result;
  }

  async waitForAsk(askId: string, waitMs: number, signal?: AbortSignal): Promise<AskResult> {
    const active = this.ask;
    if (!active || active.id !== askId) {
      return { response: "closed", url: this.url, title: this.title };
    }
    if (active.status !== "pending") {
      await this.refreshTitle().catch(() => undefined);
      return {
        response: active.status,
        ...(active.reply ? { reply: active.reply } : {}),
        url: this.url,
        title: this.title,
      };
    }
    if (this.closed) {
      return { response: "closed", url: this.url, title: this.title };
    }
    if (waitMs <= 0) {
      await this.refreshTitle().catch(() => undefined);
      return { response: "timeout", url: this.url, title: this.title };
    }
    if (signal?.aborted) {
      return { response: "timeout", url: this.url, title: this.title };
    }
    return new Promise<AskResult>((resolve) => {
      let settled = false;
      const done = (result: AskResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#askWaiters.delete(onResolve);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onResolve = (result: AskResult) => done(result);
      const onAbort = () => done({ response: "timeout", url: this.url, title: this.title });
      const timer = setTimeout(async () => {
        await this.refreshTitle().catch(() => undefined);
        done({ response: "timeout", url: this.url, title: this.title });
      }, waitMs);
      this.#askWaiters.add(onResolve);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async #bannerBackendNodeId(): Promise<number | undefined> {
    if (!this.#bannerInjected || this.closed) return undefined;
    try {
      const reply = await this.evalInTillerWorld("globalThis.__tillerBanner?.host ?? null", false);
      const objectId: string | undefined = reply?.result?.objectId;
      if (!objectId) return undefined;
      try {
        const described = await this.session.send("DOM.describeNode", { objectId });
        return described?.node?.backendNodeId;
      } finally {
        void this.session.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
      }
    } catch {
      return undefined;
    }
  }

  /** Read the page now. */
  async snapshot(): Promise<Snapshot> {
    // Clear the flag first: a mutation during the read must leave it dirty.
    this.dirty = false;
    const [frame, titleResult, bannerNodeId] = await Promise.all([
      this.#collectFrame(this.session, undefined, 0),
      this.session.send("Runtime.evaluate", { expression: "document.title", returnByValue: true }).catch(() => undefined),
      this.#bannerBackendNodeId(),
    ]);
    this.title = String(titleResult?.result?.value ?? this.title ?? "");
    const hidden = bannerNodeId ? new Set([`${this.session.id}:${bannerNodeId}`]) : undefined;
    const snapshot = buildSnapshot(frame, this.refs, { url: this.url, title: this.title, hidden });
    this.current = snapshot;
    return snapshot;
  }

  /** The current page, re-read only if it changed since the last read. */
  async fresh(): Promise<Snapshot> {
    if (this.current && !this.dirty) return this.current;
    return this.snapshot();
  }

  /** Where a frame session's viewport sits inside the tab's viewport. */
  async frameOffset(sid: string): Promise<{ x: number; y: number }> {
    let x = 0;
    let y = 0;
    let frame = this.frames.get(sid);
    while (frame) {
      const parent = this.sessionFor(frame.parentSid);
      try {
        const owner = await parent.send("DOM.getFrameOwner", { frameId: frame.targetId });
        const box = await parent.send("DOM.getBoxModel", { backendNodeId: owner.backendNodeId });
        x += box.model.content[0];
        y += box.model.content[1];
      } catch {
        break;
      }
      frame = this.frames.get(frame.parentSid);
    }
    return { x, y };
  }
}

export function shortUrl(url: string, max = 90): string {
  try {
    const u = new URL(url);
    const text = `${u.host}${u.pathname}${u.search}`;
    return text.length > max ? `${text.slice(0, max)}…` : text;
  } catch {
    return url.slice(0, max);
  }
}
