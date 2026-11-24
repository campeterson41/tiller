// Owns the Chromium process and every tab in it.

import { existsSync, renameSync } from "node:fs";
import { basename, join } from "node:path";
import type { Cdp } from "./cdp.ts";
import { levelFor, loadPolicy, readOnlyUrlPatterns, type Policy } from "./guard.ts";
import { launchChromium, type Launched, type LaunchOptions } from "./launch.ts";
import type { Paths } from "./paths.ts";
import { Tab, type TabHost } from "./tab.ts";

export class Browser implements TabHost {
  paths: Paths;
  cdp!: Cdp;
  launched!: Launched;
  policy: Policy;
  tabs = new Map<string, Tab>();
  #byTarget = new Map<string, Tab>();
  #bySession = new Map<string, Tab>();
  #awaiting = new Map<string, (tab: Tab) => void>();
  #nextTab = 1;
  #prefix = crypto.randomUUID().slice(0, 8);
  #downloads = new Map<string, { name: string; frameId: string }>();
  /** Called when a page opens a tab on its own (a popup). */
  onPopup: ((tab: Tab, opener: Tab | undefined) => void) | undefined;
  onTabClosed: ((tab: Tab) => void) | undefined;
  onExit: (() => void) | undefined;

  constructor(paths: Paths) {
    this.paths = paths;
    this.policy = loadPolicy(paths.policy);
  }

  readOnlyPatterns(): string[] {
    return readOnlyUrlPatterns(this.policy);
  }

  isReadOnly(url: string): boolean {
    return levelFor(this.policy, url) === "read";
  }

  async reloadPolicy(): Promise<void> {
    this.policy = loadPolicy(this.paths.policy);
    await Promise.all([...this.tabs.values()].map((tab) => tab.applyPolicy()));
  }

  async start(options: LaunchOptions = {}): Promise<void> {
    this.launched = await launchChromium(this.paths, options);
    this.cdp = this.launched.cdp;
    this.cdp.onClose = () => this.onExit?.();

    this.cdp.on("Target.attachedToTarget", (p, parentSid) => {
      this.#onAttached(p, parentSid).catch((error) => process.stderr.write(`tiller: attach failed: ${error}\n`));
    });
    this.cdp.on("Target.detachedFromTarget", (p) => {
      const tab = this.#bySession.get(p.sessionId);
      if (!tab) return;
      this.#bySession.delete(p.sessionId);
      if (tab.session.id === p.sessionId) this.#forget(tab);
      else tab.detachFrame(p.sessionId);
    });
    this.cdp.on("Target.targetInfoChanged", (p) => {
      const tab = this.#byTarget.get(p.targetInfo?.targetId);
      if (tab && p.targetInfo.title) tab.title = p.targetInfo.title;
    });
    this.cdp.on("Browser.downloadWillBegin", (p) => {
      const raw = typeof p.suggestedFilename === "string" ? basename(p.suggestedFilename) : "";
      const name = raw && raw !== "." && raw !== ".." ? raw : "download";
      this.#downloads.set(p.guid, { name, frameId: p.frameId });
    });
    this.cdp.on("Browser.downloadProgress", (p) => {
      const info = this.#downloads.get(p.guid);
      if (!info || p.state === "inProgress") return;
      this.#downloads.delete(p.guid);
      const tab = [...this.tabs.values()].find((t) => t.mainFrameId === info.frameId) ?? [...this.tabs.values()].at(-1);
      if (p.state !== "completed") {
        tab?.events.push(`download ${info.name} ${p.state}`);
        return;
      }
      let target = join(this.paths.downloads, info.name);
      for (let i = 1; existsSync(target); i++) {
        const dot = info.name.lastIndexOf(".");
        target = join(this.paths.downloads, dot > 0 ? `${info.name.slice(0, dot)}-${i}${info.name.slice(dot)}` : `${info.name}-${i}`);
      }
      try {
        renameSync(join(this.paths.downloads, p.guid), target);
        tab?.events.push(`downloaded ${target}`);
      } catch {
        tab?.events.push(`downloaded ${join(this.paths.downloads, p.guid)}`);
      }
    });

    await this.cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: this.paths.downloads, eventsEnabled: true }).catch(() => undefined);
    await this.cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }] });
  }

  async #onAttached(p: any, parentSid: string | undefined): Promise<void> {
    const info = p.targetInfo;
    const session = this.cdp.session(p.sessionId);
    if (info.type === "iframe" && parentSid) {
      const tab = this.#bySession.get(parentSid);
      if (!tab) return;
      this.#bySession.set(p.sessionId, tab);
      tab.attachFrame(session, info.targetId, parentSid);
      return;
    }
    if (info.type !== "page" || parentSid) {
      if (p.waitingForDebugger) await session.send("Runtime.runIfWaitingForDebugger").catch(() => undefined);
      return;
    }
    const tab = new Tab(`${this.#prefix}-t${this.#nextTab++}`, info.targetId, session, this);
    tab.url = info.url || "about:blank";
    tab.openerId = info.openerId;
    tab.contextId = info.browserContextId;
    this.#bySession.set(p.sessionId, tab);
    await tab.setup(!!p.waitingForDebugger);
    if (tab.closed) return;
    this.tabs.set(tab.id, tab);
    this.#byTarget.set(info.targetId, tab);
    const waiter = this.#awaiting.get(info.targetId);
    if (waiter) {
      this.#awaiting.delete(info.targetId);
      waiter(tab);
    } else if (info.openerId) {
      this.onPopup?.(tab, this.#byTarget.get(info.openerId));
    }
  }

  #forget(tab: Tab): void {
    if (tab.closed) return;
    tab.closed = true;
    this.tabs.delete(tab.id);
    this.#byTarget.delete(tab.targetId);
    this.cdp.dropSession(tab.session.id);
    for (const sid of tab.frames.keys()) {
      this.#bySession.delete(sid);
      this.cdp.dropSession(sid);
    }
    this.onTabClosed?.(tab);
  }

  /** Open a tab. The browser's first blank tab is reused when it is free. */
  async newTab(owner: string, contextId?: string): Promise<Tab> {
    if (!contextId) {
      for (const tab of this.tabs.values()) {
        if (!tab.owner && tab.url === "about:blank" && !tab.closed) {
          tab.owner = owner;
          return tab;
        }
      }
    }
    const params: Record<string, unknown> = { url: "about:blank" };
    if (contextId) params.browserContextId = contextId;
    const { targetId } = await this.cdp.send("Target.createTarget", params);
    const known = this.#byTarget.get(targetId);
    const tab = known ?? (await new Promise<Tab>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#awaiting.delete(targetId);
        reject(new Error("Tab setup timed out"));
      }, 10000);
      this.#awaiting.set(targetId, tab => {
        clearTimeout(timeout);
        resolve(tab);
      });
    }));
    tab.owner = owner;
    return tab;
  }

  async newContext(): Promise<string> {
    const { browserContextId } = await this.cdp.send("Target.createBrowserContext", { disposeOnDetach: false });
    return browserContextId;
  }

  async closeTab(tab: Tab): Promise<void> {
    if (tab.closed) return;
    await this.cdp.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => undefined);
    this.#forget(tab);
  }

  async stop(): Promise<void> {
    this.cdp.onClose = undefined;
    await this.cdp.send("Browser.close").catch(() => undefined);
    const child = this.launched.process;
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
