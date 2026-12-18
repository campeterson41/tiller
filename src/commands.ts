import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  MAX_WAIT_SECONDS,
  PendingWait,
  parseAskStatusArgs,
  parseShowArgs,
  sendDesktopNotification,
  type AskRecord,
} from "./ask.ts";
import type { Browser } from "./browser.ts";
import { classify, CONTEXT_FUNCTION, decide } from "./guard.ts";
import { diffSnapshots } from "./diff.ts";
import { renderTree } from "./snapshot.ts";
import type { Tab } from "./tab.ts";
import {
  SPECIAL_WORKSPACE,
  hideBrowserWindows,
  showBrowserWindow,
  toggleBrowserWindow,
} from "./window.ts";

const KEY_CODES: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

const MODIFIERS: Record<string, number> = {
  Alt: 1,
  Control: 2,
  Ctrl: 2,
  Meta: 4,
  Cmd: 4,
  Shift: 8,
};

const EDITABLE_SELECTOR =
  "textarea,input:not([type]),input:is([type=text],[type=search],[type=email],[type=url],[type=tel],[type=number],[type=date],[type=time],[type=datetime-local],[type=month],[type=week],[type=color],[type=range],[type=password])";

function parseHttpUrl(raw: string | undefined): URL {
  if (!raw) throw Error("Expected an HTTP(S) URL");
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw Error("Expected an HTTP(S) URL without credentials");
  }
  return url;
}

async function withElement<T>(tab: Tab, ref: string, fn: (ctx: {
  entry: NonNullable<ReturnType<Tab["refs"]["byRef"]["get"]>>;
  session: ReturnType<Tab["sessionFor"]>;
  objectId: string;
  call: (source: string, args?: unknown[]) => Promise<any>;
}) => Promise<T>): Promise<T> {
  const entry = tab.refs.byRef.get(ref);
  if (!entry?.alive || !tab.seen) throw Error("Unknown or stale ref. Read the tab again.");
  const session = tab.sessionFor(entry.sid);
  const { object } = await session.send("DOM.resolveNode", { backendNodeId: entry.backendId });
  if (!object?.objectId) throw Error("Element disappeared");
  const objectId: string = object.objectId;
  const call = async (source: string, args: unknown[] = []) => {
    const reply = await session.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: source,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    });
    if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description || "Element action failed");
    return reply.result.value;
  };
  try {
    return await fn({ entry, session, objectId, call });
  } finally {
    void session.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

async function raceDialog<T>(tab: Tab, action: Promise<T>): Promise<T | "dialog"> {
  const waiter = tab.dialogOpened();
  try {
    const result = await Promise.race([action, waiter.promise]);
    if (result === "dialog") {
      void action.catch(() => undefined);
    }
    return result;
  } finally {
    waiter.cancel();
  }
}

interface ActionOptions {
  confirmDelete?: boolean;
}

function holdMessage(decision: "confirm" | "deny", cls: string, summary: string): string {
  const hint = decision === "confirm" && cls === "delete"
    ? " Ask the user for explicit permission first, then retry with --confirm-delete (or confirmDelete: true in MCP)."
    : "";
  return `Held for human review (${cls}): ${summary}${hint}`;
}

async function clickRef(browser: Browser, tab: Tab, ref: string, options: ActionOptions = {}): Promise<boolean> {
  let confirmedDelete = false;
  await withElement(tab, ref, async ({ entry, session, call }) => {
    const context = await call(CONTEXT_FUNCTION);
    if (!context) throw Error("Element disappeared");
    const action = classify(context, entry.name);
    const decision = decide(browser.policy, tab.url, action.cls, options);
    if (decision !== "allow") {
      throw Error(holdMessage(decision, action.cls, action.summary || entry.name));
    }
    if (action.cls === "delete" && options.confirmDelete && decide(browser.policy, tab.url, action.cls) === "confirm") {
      confirmedDelete = true;
    }
    await call(`function() {
      if (!this.isConnected || this.matches(':disabled,[aria-disabled=true]')) throw Error('Control unavailable');
    }`);
    await session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: entry.backendId }).catch(() => undefined);
    let dispatched = false;
    try {
      const { quads } = await session.send("DOM.getContentQuads", { backendNodeId: entry.backendId });
      const quad: number[] | undefined = quads?.[0];
      if (quad && quad.length === 8) {
        const xs = [quad[0], quad[2], quad[4], quad[6]];
        const ys = [quad[1], quad[3], quad[5], quad[7]];
        const width = Math.max(...xs) - Math.min(...xs);
        const height = Math.max(...ys) - Math.min(...ys);
        if (width > 0 && height > 0) {
          const offset = await tab.frameOffset(entry.sid);
          const x = (Math.min(...xs) + Math.max(...xs)) / 2 + offset.x;
          const y = (Math.min(...ys) + Math.max(...ys)) / 2 + offset.y;
          await tab.session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          await raceDialog(tab, tab.session.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }));
          if (!tab.dialog) {
            await raceDialog(tab, tab.session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }));
          }
          dispatched = true;
        }
      }
    } catch {
      /* Fall back to DOM click below. */
    }
    if (!dispatched) {
      await raceDialog(tab, call(`function() {
        if (!this.isConnected || this.matches(':disabled,[aria-disabled=true]') || typeof this.click !== 'function')
          throw Error('Control unavailable');
        this.click();
      }`));
    }
  });
  return confirmedDelete;
}

async function fillRef(browser: Browser, tab: Tab, ref: string, value: string): Promise<void> {
  if (browser.isReadOnly(tab.url)) throw Error("Read-only page");
  await withElement(tab, ref, async ({ call }) => {
    await call(`function(value, selector) {
      if (!this.isConnected || this.disabled || this.readOnly) throw Error('Expected an editable text field');
      if (this.matches(selector)) {
        if (typeof this.focus === 'function') this.focus();
        const proto = this.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(this, value);
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
      if (this.isContentEditable) {
        this.focus();
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(this);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        if (!document.execCommand || !document.execCommand('insertText', false, value)) {
          this.textContent = value;
          this.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
      }
      throw Error('Expected an editable text field');
    }`, [value, EDITABLE_SELECTOR]);
  });
}

async function selectRef(browser: Browser, tab: Tab, ref: string, value: string): Promise<void> {
  if (browser.isReadOnly(tab.url)) throw Error("Read-only page");
  await withElement(tab, ref, async ({ call }) => {
    await call(`function(target) {
      if (!this.isConnected || this.tagName !== 'SELECT' || this.disabled) throw Error('Expected an enabled select element');
      const options = Array.from(this.options);
      const needle = String(target).trim().toLowerCase();
      const match = options.find((o) => !o.disabled && o.value === target)
        || options.find((o) => !o.disabled && o.textContent.trim().toLowerCase() === needle);
      if (!match) throw Error('Option not found: ' + target);
      this.focus();
      this.value = match.value;
      this.dispatchEvent(new Event('input', { bubbles: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
    }`, [value]);
  });
}

async function pressKey(browser: Browser, tab: Tab, keySpec: string, ref?: string, options: ActionOptions = {}): Promise<boolean> {
  let confirmedDelete = false;
  const parts = keySpec.split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) throw Error("Missing key name");
  const mainKey = parts.pop()!;
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part];
    if (!bit) throw Error(`Unknown modifier: ${part}`);
    modifiers |= bit;
  }
  const spec = KEY_CODES[mainKey] ?? (mainKey.length === 1
    ? { key: mainKey, code: /^[a-z]$/i.test(mainKey) ? `Key${mainKey.toUpperCase()}` : "", keyCode: mainKey.toUpperCase().charCodeAt(0), text: modifiers & 6 ? undefined : mainKey }
    : { key: mainKey, code: mainKey, keyCode: 0 });

  if (ref) {
    await withElement(tab, ref, async ({ entry, call }) => {
      if (spec.key === "Enter") {
        const context = await call(CONTEXT_FUNCTION);
        const action = classify(context, entry.name, true);
        const decision = decide(browser.policy, tab.url, action.cls, options);
        if (decision !== "allow") {
          throw Error(holdMessage(decision, action.cls, action.summary || entry.name));
        }
        if (action.cls === "delete" && options.confirmDelete && decide(browser.policy, tab.url, action.cls) === "confirm") {
          confirmedDelete = true;
        }
      }
      await call(`function() { if (!this.isConnected) throw Error('Element disappeared'); if (typeof this.focus === 'function') this.focus(); }`);
    });
  } else if (spec.key === "Enter") {
    const active = await tab.session.send("Runtime.evaluate", {
      expression: `(() => { const el = document.activeElement; if (!el) return null; return (${CONTEXT_FUNCTION}).call(el); })()`,
      returnByValue: true,
    });
    const ctx = active?.result?.value ?? null;
    if (ctx) {
      const action = classify(ctx, ctx.submitLabel || ctx.label || "", true);
      const decision = decide(browser.policy, tab.url, action.cls, options);
      if (decision !== "allow") {
        throw Error(holdMessage(decision, action.cls, action.summary || ctx.label));
      }
      if (action.cls === "delete" && options.confirmDelete && decide(browser.policy, tab.url, action.cls) === "confirm") {
        confirmedDelete = true;
      }
    }
  }

  const downParams: Record<string, unknown> = {
    type: spec.text && !(modifiers & 7) ? "keyDown" : "rawKeyDown",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    nativeVirtualKeyCode: spec.keyCode,
    modifiers,
  };
  if (spec.text && !(modifiers & 7)) downParams.text = spec.text;
  await raceDialog(tab, tab.session.send("Input.dispatchKeyEvent", downParams));
  if (!tab.dialog) {
    await raceDialog(tab, tab.session.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
      modifiers,
    }));
  }
  return confirmedDelete;
}

async function scrollTab(tab: Tab, target: string): Promise<void> {
  if (/^e\d+$/.test(target)) {
    const entry = tab.refs.byRef.get(target);
    if (!entry?.alive || !tab.seen) throw Error("Unknown or stale ref. Read the tab again.");
    const session = tab.sessionFor(entry.sid);
    await session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: entry.backendId });
    return;
  }
  let expr: string;
  if (target === "down") expr = "window.scrollBy(0, Math.round(window.innerHeight * 0.85))";
  else if (target === "up") expr = "window.scrollBy(0, -Math.round(window.innerHeight * 0.85))";
  else if (target === "top") expr = "window.scrollTo(0, 0)";
  else if (target === "bottom") expr = "window.scrollTo(0, document.documentElement.scrollHeight)";
  else if (/^-?\d+$/.test(target)) expr = `window.scrollBy(0, ${Number(target)})`;
  else throw Error("Expected scroll target: down, up, top, bottom, pixel delta, or element ref");
  await tab.session.send("Runtime.evaluate", { expression: expr, returnByValue: true });
}

interface BatchStep {
  action: "fill" | "click" | "press" | "select" | "scroll" | "goto" | "wait";
  ref?: string;
  value?: string;
  key?: string;
  target?: string;
  url?: string;
  ms?: number;
  confirmDelete?: boolean;
}

function parseBatch(raw: string | undefined): BatchStep[] {
  if (!raw) throw Error("Missing batch JSON steps");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > 32) {
    throw Error("Expected 1 to 32 batch steps");
  }
  const allowed = new Set(["fill", "click", "press", "select", "scroll", "goto", "wait"]);
  for (const step of parsed) {
    if (!step || typeof step !== "object" || Array.isArray(step) || !allowed.has((step as any).action)) {
      throw Error("Unsupported batch step action");
    }
  }
  return parsed as BatchStep[];
}

function readHistory(log: string) {
  if (!existsSync(log)) return [];
  const raw = readFileSync(log, "utf8").trim();
  if (!raw) return [];
  const lines = raw.split("\n").filter(Boolean).slice(-100);
  const out: unknown[] = [];
  for (const line of lines) {
    try { out.push(JSON.parse(line)); } catch { /* ignore partial trailing line */ }
  }
  return out;
}

function formatAskSummary(ask: AskRecord) {
  return {
    id: ask.id,
    status: ask.status,
    message: ask.message,
    ...(ask.status === "done" || ask.status === "cant" || ask.status === "closed" ? { response: ask.status } : {}),
    ...(ask.reply ? { reply: ask.reply } : {}),
  };
}

export async function dispatchCommand(browser: Browser, args: string[]): Promise<unknown> {
  const [verb, id, arg2, arg3] = args;
  const log = join(browser.paths.logs, "actions.jsonl");
  const recordBrowser = (outcome: string, tabId?: string) => appendFileSync(
    log,
    JSON.stringify({
      time: new Date().toISOString(),
      tab: tabId,
      action: verb,
      outcome,
    }) + "\n",
    { mode: 0o600 },
  );
  if (verb === "tabs") return Array.from(browser.tabs.values(), (tab) => ({ tab: tab.id, title: tab.title, url: tab.url }));
  if (verb === "history") return readHistory(log);
  if (verb === "ask-status") {
    const parsed = parseAskStatusArgs(args);
    const tab = browser.tabs.get(parsed.tab);
    if (!tab) {
      const closed = browser.lastClosedAsk.get(parsed.tab);
      if (closed) {
        return {
          tab: parsed.tab,
          status: closed.response,
          response: closed.response,
          ...(closed.reply ? { reply: closed.reply } : {}),
          url: closed.url,
          title: closed.title,
        };
      }
      throw Error("Unknown tab. Use tiller tabs.");
    }
    if (parsed.clear) {
      await tab.cancelAsk();
      await tab.refreshTitle();
      recordBrowser("ask-cleared", tab.id);
      return { tab: tab.id, status: "cleared", url: tab.url, title: tab.title };
    }
    const active = tab.ask;
    if (!active) {
      await tab.refreshTitle();
      return { tab: tab.id, status: "none", url: tab.url, title: tab.title };
    }
    if (active.status !== "pending") {
      await tab.refreshTitle();
      return {
        tab: tab.id,
        status: active.status,
        response: active.status,
        ...(active.reply ? { reply: active.reply } : {}),
        url: tab.url,
        title: tab.title,
      };
    }
    if (parsed.waitSeconds !== undefined && parsed.waitSeconds > 0) {
      const askId = active.id;
      const waitMs = parsed.waitSeconds * 1000;
      const capped = parsed.requestedWaitSeconds !== undefined && parsed.requestedWaitSeconds > MAX_WAIT_SECONDS;
      return new PendingWait(async (signal) => {
        const waited = await tab.waitForAsk(askId, waitMs, signal);
        return {
          tab: tab.id,
          ...waited,
          ...(waited.response === "timeout" && capped ? { cappedSeconds: MAX_WAIT_SECONDS } : {}),
        };
      });
    }
    await tab.refreshTitle();
    return {
      tab: tab.id,
      status: "pending",
      message: active.message,
      url: tab.url,
      title: tab.title,
    };
  }
  if (verb === "show") {
    const parsed = parseShowArgs(args);
    if (browser.headless) {
      throw Error("Cannot show window in headless mode (TILLER_HEADLESS=1). Restart Tiller without TILLER_HEADLESS.");
    }
    let selected: Tab | undefined;
    if (parsed.tab) {
      selected = browser.tabs.get(parsed.tab);
      if (!selected) throw Error("Unknown tab. Use tiller tabs.");
      await selected.session.send("Page.bringToFront");
    }
    if (parsed.message !== undefined) {
      await selected!.startAsk(parsed.message);
    }
    const status = await showBrowserWindow(browser.launched?.process.pid, browser.windowClass);
    if (parsed.message !== undefined) {
      sendDesktopNotification(parsed.message);
      recordBrowser("asked", selected!.id);
    } else {
      recordBrowser("shown", selected?.id);
    }
    if (parsed.waitSeconds !== undefined) {
      const targetTab = selected!;
      const active = targetTab.ask;
      if (!active) {
        throw Error("No active prompt on this tab. Pass --message to show one.");
      }
      const askId = active.id;
      const waitMs = parsed.waitSeconds * 1000;
      const capped = parsed.requestedWaitSeconds !== undefined && parsed.requestedWaitSeconds > MAX_WAIT_SECONDS;
      return new PendingWait(async (signal) => {
        const waited = await targetTab.waitForAsk(askId, waitMs, signal);
        return {
          ...status,
          tab: targetTab.id,
          ...waited,
          ...(waited.response === "timeout" && capped ? { cappedSeconds: MAX_WAIT_SECONDS } : {}),
        };
      });
    }
    if (selected) {
      await selected.refreshTitle();
      return {
        ...status,
        tab: selected.id,
        url: selected.url,
        title: selected.title,
        ...(selected.ask ? { status: selected.ask.status, ask: formatAskSummary(selected.ask) } : {}),
      };
    }
    return status;
  }
  if (verb === "hide") {
    if (browser.headless) {
      return { visible: false, headless: true, workspace: SPECIAL_WORKSPACE };
    }
    const status = hideBrowserWindows(browser.launched?.process.pid, browser.windowClass);
    recordBrowser("hidden");
    return status;
  }
  if (verb === "toggle") {
    if (browser.headless) {
      throw Error("Cannot show window in headless mode (TILLER_HEADLESS=1). Restart Tiller without TILLER_HEADLESS.");
    }
    const status = await toggleBrowserWindow(browser.launched?.process.pid, browser.windowClass);
    recordBrowser(status.visible ? "shown" : "hidden");
    return status;
  }

  let tab: Tab;
  if (verb === "open") {
    const url = parseHttpUrl(id);
    tab = await browser.newTab("cli");
    tab.beginAction();
    try {
      const nav = await tab.session.send("Page.navigate", { url: url.href });
      if (nav.errorText) throw Error(nav.errorText);
    } catch (error) {
      await browser.closeTab(tab);
      throw error;
    }
  } else {
    const found = browser.tabs.get(id);
    if (!found) throw Error("Unknown tab. Use tiller tabs.");
    tab = found;
  }

  const record = (outcome: string, refOverride?: string) => appendFileSync(
    log,
    JSON.stringify({
      time: new Date().toISOString(),
      tab: tab.id,
      action: verb,
      ref: /^e\d+$/.test(refOverride ?? arg2 ?? "") ? (refOverride ?? arg2) : undefined,
      outcome,
    }) + "\n",
    { mode: 0o600 },
  );

  if (verb === "close") {
    await browser.closeTab(tab);
    record("closed");
    return { closed: id };
  }
  if (verb === "console") {
    const errorsOnly = args.includes("--errors");
    const entries = errorsOnly ? tab.console.filter((e) => e.level === "error") : tab.console;
    return { tab: tab.id, url: tab.url, entries };
  }
  if (verb === "net") {
    const failedOnly = args.includes("--failed");
    const entries = failedOnly
      ? tab.net.filter((e) => e.blocked || (e.status !== undefined && e.status >= 400) || (e.error && e.error !== "canceled"))
      : tab.net;
    return { tab: tab.id, url: tab.url, entries };
  }
  if (verb === "eval") {
    const expression = args.slice(2).join(" ");
    if (!expression) throw Error("Missing JS expression");
    const reply = await tab.session.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (reply.exceptionDetails) {
      throw Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text || "Eval failed");
    }
    record("evaluated");
    return { tab: tab.id, url: tab.url, value: reply.result?.value };
  }
  if (verb === "screenshot") {
    const fullPage = args.includes("--full");
    // Chromium can suspend frame production for a background tab.
    await tab.session.send("Page.bringToFront");
    const settled = await tab.settle();
    const { data } = await tab.session.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: fullPage,
    });
    const png = Buffer.from(data, "base64");
    const path = join(browser.paths.shots, `${tab.id}-${crypto.randomUUID()}.png`);
    writeFileSync(path, png, { mode: 0o600, flag: "wx" });
    record("captured");
    return { tab: tab.id, url: tab.url, path, width: png.readUInt32BE(16), height: png.readUInt32BE(20), fullPage, settled };
  }

  const before = tab.seen;
  let extraResult: Record<string, unknown> = {};

  if (verb === "click") {
    const confirmDelete = args.includes("--confirm-delete");
    const [ref] = args.slice(2).filter((a) => a !== "--confirm-delete");
    if (!ref) throw Error("Missing ref");
    tab.beginAction();
    let confirmedDelete = false;
    try { confirmedDelete = await clickRef(browser, tab, ref, { confirmDelete }); }
    catch (error) { record("failed or held", ref); throw error; }
    record(confirmedDelete ? "dispatched (confirmed delete)" : "dispatched", ref);
  } else if (verb === "fill") {
    const text = args.length > 4 ? args.slice(3).join(" ") : arg3;
    if (!arg2 || text === undefined) throw Error("Missing ref or text");
    tab.beginAction();
    try { await fillRef(browser, tab, arg2, text); }
    catch (error) { record("failed or held"); throw error; }
    record("dispatched");
  } else if (verb === "select") {
    const text = args.length > 4 ? args.slice(3).join(" ") : arg3;
    if (!arg2 || text === undefined) throw Error("Missing ref or option value");
    tab.beginAction();
    try { await selectRef(browser, tab, arg2, text); }
    catch (error) { record("failed or held"); throw error; }
    record("dispatched");
  } else if (verb === "press") {
    const confirmDelete = args.includes("--confirm-delete");
    const [key, ref] = args.slice(2).filter((a) => a !== "--confirm-delete");
    if (!key) throw Error("Missing key name");
    tab.beginAction();
    let confirmedDelete = false;
    try { confirmedDelete = await pressKey(browser, tab, key, ref, { confirmDelete }); }
    catch (error) { record("failed or held", ref); throw error; }
    record(confirmedDelete ? "dispatched (confirmed delete)" : "dispatched", ref);
  } else if (verb === "scroll") {
    tab.beginAction();
    await scrollTab(tab, arg2 || "down");
    record("scrolled");
  } else if (verb === "goto") {
    const url = parseHttpUrl(arg2);
    tab.beginAction();
    const nav = await tab.session.send("Page.navigate", { url: url.href });
    if (nav.errorText) throw Error(nav.errorText);
    record("navigated");
  } else if (verb === "back" || verb === "forward") {
    const history = await tab.session.send("Page.getNavigationHistory");
    const nextIndex = history.currentIndex + (verb === "back" ? -1 : 1);
    const entry = history.entries?.[nextIndex];
    if (!entry) throw Error(`No ${verb} history entry`);
    tab.beginAction();
    await tab.session.send("Page.navigateToHistoryEntry", { entryId: entry.id });
    record(verb);
  } else if (verb === "reload") {
    tab.beginAction();
    await tab.session.send("Page.reload", {});
    record("reloaded");
  } else if (verb === "dialog") {
    if (!["accept", "dismiss"].includes(arg2 ?? "")) throw Error("Expected accept or dismiss");
    const promptText = args.length > 4 ? args.slice(3).join(" ") : arg3;
    tab.beginAction();
    await tab.answerDialog(arg2 === "accept", promptText);
    record(arg2!);
  } else if (verb === "batch") {
    const batchConfirmDelete = args.includes("--confirm-delete");
    const [rawSteps] = args.slice(2).filter((a) => a !== "--confirm-delete");
    const steps = parseBatch(rawSteps);
    tab.beginAction();
    let completed = 0;
    let confirmedDelete = false;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (tab.dialog) break;
      const stepOptions: ActionOptions = { confirmDelete: Boolean(step.confirmDelete || batchConfirmDelete) };
      try {
        if (step.action === "fill") {
          if (!step.ref || step.value === undefined) throw Error("Missing ref or value");
          await fillRef(browser, tab, step.ref, step.value);
        } else if (step.action === "click") {
          if (!step.ref) throw Error("Missing ref");
          if (await clickRef(browser, tab, step.ref, stepOptions)) confirmedDelete = true;
        } else if (step.action === "select") {
          if (!step.ref || step.value === undefined) throw Error("Missing ref or value");
          await selectRef(browser, tab, step.ref, step.value);
        } else if (step.action === "press") {
          if (!step.key) throw Error("Missing key");
          if (await pressKey(browser, tab, step.key, step.ref, stepOptions)) confirmedDelete = true;
        } else if (step.action === "scroll") {
          await scrollTab(tab, step.target || "down");
        } else if (step.action === "goto") {
          const url = parseHttpUrl(step.url);
          const nav = await tab.session.send("Page.navigate", { url: url.href });
          if (nav.errorText) throw Error(nav.errorText);
          if (i < steps.length - 1) {
            await tab.settle();
            tab.seen = await tab.snapshot();
          }
        } else if (step.action === "wait") {
          if (typeof step.ms === "number" && step.ms > 0) await delay(Math.min(step.ms, 10_000));
          else await tab.settle();
        }
        completed++;
      } catch (error) {
        record("failed or held");
        throw Error(`Step ${i} (${step.action}): ${(error as Error).message}. ${completed} earlier step(s) dispatched.`);
      }
    }
    record(confirmedDelete ? `batch:${completed} (confirmed delete)` : `batch:${completed}`);
    extraResult = { steps: completed };
  } else if (!["open", "read"].includes(verb)) {
    throw Error("Unknown command");
  }

  if (verb === "open") record("opened");
  const settled = await tab.settle();
  if (tab.dialog) {
    return {
      tab: tab.id,
      url: tab.url,
      title: tab.title,
      settled,
      ...extraResult,
      dialog: tab.dialog,
      events: tab.takeEvents(),
    };
  }
  const page = await tab.snapshot();
  tab.seen = page;
  const diff = before && verb !== "read" ? diffSnapshots(before, page) : null;
  const content = diff && !diff.wholesale
    ? { changes: diff.lines }
    : { outline: renderTree(page.roots, args.includes("--all") && verb === "read" ? { maxLines: Infinity, maxSiblings: Infinity } : {}).text };
  return {
    tab: tab.id,
    url: page.url,
    title: page.title,
    settled,
    ...extraResult,
    ...content,
    events: tab.takeEvents(),
  };
}

export async function command(browser: Browser, args: string[]): Promise<any> {
  const out = await dispatchCommand(browser, args);
  if (out instanceof PendingWait) return out.run();
  return out;
}
