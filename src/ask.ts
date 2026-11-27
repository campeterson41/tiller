// On-page user prompt banner, wait handling, and desktop notifications.
// Runs inside Tiller's isolated CDP world ("tiller") with a closed shadow root
// so page scripts and styles cannot inspect, restyle, or forge user responses.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ASK_BINDING = "__tillerAsk";
export const ASK_WORLD = "tiller";
export const ASK_HOST_TAG = "tiller-ask-banner";
export const MAX_WAIT_SECONDS = 120;
export const MAX_MESSAGE_LENGTH = 500;
export const MAX_REPLY_LENGTH = 500;

export type AskResponse = "done" | "cant" | "timeout" | "closed";
export type AskStatus = "pending" | "done" | "cant" | "closed";

export interface AskRecord {
  id: string;
  message: string;
  status: AskStatus;
  reply?: string;
  scriptId?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface AskResult {
  response: AskResponse;
  reply?: string;
  url: string;
  title: string;
}

export interface ParsedShowArgs {
  tab?: string;
  message?: string;
  waitSeconds?: number;
  requestedWaitSeconds?: number;
}

export interface ParsedAskStatusArgs {
  tab: string;
  waitSeconds?: number;
  requestedWaitSeconds?: number;
  clear: boolean;
}

export class PendingWait {
  run: (signal?: AbortSignal) => Promise<unknown>;
  constructor(run: (signal?: AbortSignal) => Promise<unknown>) {
    this.run = run;
  }
}

export function capWaitSeconds(raw: number): number {
  if (!Number.isFinite(raw) || raw < 0) {
    throw new Error("Expected a non-negative number of seconds for --wait");
  }
  return Math.min(raw, MAX_WAIT_SECONDS);
}

function parseWaitValue(raw: string | undefined): { waitSeconds: number; requestedWaitSeconds: number } {
  if (raw === undefined || raw.trim() === "") {
    throw new Error("Missing seconds value after --wait");
  }
  const parsed = Number(raw);
  const capped = capWaitSeconds(parsed);
  return { waitSeconds: capped, requestedWaitSeconds: parsed };
}

export function normalizeMessage(raw: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) throw new Error("Message cannot be empty");
  return cleaned.slice(0, MAX_MESSAGE_LENGTH);
}

export function parseShowArgs(args: string[]): ParsedShowArgs {
  let tab: string | undefined;
  let message: string | undefined;
  let waitSeconds: number | undefined;
  let requestedWaitSeconds: number | undefined;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--message" || arg === "-m") {
      const val = args[++i];
      if (val === undefined) throw new Error("Missing text after --message");
      message = normalizeMessage(val);
    } else if (arg.startsWith("--message=")) {
      message = normalizeMessage(arg.slice("--message=".length));
    } else if (arg === "--wait" || arg === "-w") {
      const parsed = parseWaitValue(args[++i]);
      waitSeconds = parsed.waitSeconds;
      requestedWaitSeconds = parsed.requestedWaitSeconds;
    } else if (arg.startsWith("--wait=")) {
      const parsed = parseWaitValue(arg.slice("--wait=".length));
      waitSeconds = parsed.waitSeconds;
      requestedWaitSeconds = parsed.requestedWaitSeconds;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown show option: ${arg}`);
    } else if (!tab) {
      tab = arg;
    } else {
      throw new Error(`Unexpected show argument: ${arg}`);
    }
  }

  if ((message !== undefined || waitSeconds !== undefined) && !tab) {
    throw new Error("A tab ID is required when passing --message or --wait");
  }

  return { tab, message, waitSeconds, requestedWaitSeconds };
}

export function parseAskStatusArgs(args: string[]): ParsedAskStatusArgs {
  let tab: string | undefined;
  let waitSeconds: number | undefined;
  let requestedWaitSeconds: number | undefined;
  let clear = false;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--wait" || arg === "-w") {
      const parsed = parseWaitValue(args[++i]);
      waitSeconds = parsed.waitSeconds;
      requestedWaitSeconds = parsed.requestedWaitSeconds;
    } else if (arg.startsWith("--wait=")) {
      const parsed = parseWaitValue(arg.slice("--wait=".length));
      waitSeconds = parsed.waitSeconds;
      requestedWaitSeconds = parsed.requestedWaitSeconds;
    } else if (arg === "--clear") {
      clear = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown ask-status option: ${arg}`);
    } else if (!tab) {
      tab = arg;
    } else {
      throw new Error(`Unexpected ask-status argument: ${arg}`);
    }
  }

  if (!tab) throw new Error("Missing tab ID. Usage: tiller ask-status TAB [--wait SECONDS] [--clear]");
  return { tab, waitSeconds, requestedWaitSeconds, clear };
}

export function parseBindingPayload(
  raw: unknown,
  expectedId: string,
): { response: "done" | "cant"; reply?: string } | null {
  if (typeof raw !== "string") return null;
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.id !== expectedId) return null;
  if (parsed.response !== "done" && parsed.response !== "cant") return null;
  const reply = typeof parsed.reply === "string"
    ? parsed.reply.replace(/\r?\n/g, " ").trim().slice(0, MAX_REPLY_LENGTH)
    : "";
  return reply ? { response: parsed.response, reply } : { response: parsed.response };
}

function defaultNotificationIcon(): string | undefined {
  const png = fileURLToPath(new URL("../assets/tiller-app-icon.png", import.meta.url));
  if (existsSync(png)) return png;
  const svg = fileURLToPath(new URL("../assets/tiller-app-icon.svg", import.meta.url));
  if (existsSync(svg)) return svg;
  return undefined;
}

export type NotifyRunner = (command: string, args: string[], env: NodeJS.ProcessEnv) => boolean;

function defaultNotifyRunner(command: string, args: string[], env: NodeJS.ProcessEnv): boolean {
  try {
    const child = spawn(command, args, {
      stdio: "ignore",
      detached: true,
      env,
    });
    child.on("error", () => {
      /* fail quietly if notify-send is unavailable */
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function sendDesktopNotification(
  message: string,
  options: {
    appName?: string;
    icon?: string;
    env?: NodeJS.ProcessEnv;
    runner?: NotifyRunner;
  } = {},
): boolean {
  const env = options.env ?? process.env;
  const appName = options.appName ?? "Tiller";
  const icon = options.icon ?? defaultNotificationIcon();
  const binary = existsSync("/usr/bin/notify-send") ? "/usr/bin/notify-send" : "notify-send";
  const args = ["-a", appName];
  if (icon) args.push("-i", icon);
  args.push("--", appName, message.slice(0, MAX_MESSAGE_LENGTH));
  const runner = options.runner ?? defaultNotifyRunner;
  return runner(binary, args, env);
}

// Inline banner script evaluated in the isolated "tiller" world.
// Uses a closed shadow root, pure DOM construction (no innerHTML), and
// communicates back only via the isolated-world __tillerAsk CDP binding.
export function buildBannerScript(id: string, message: string): string {
  const idJson = JSON.stringify(id);
  const messageJson = JSON.stringify(message);
  const tagJson = JSON.stringify(ASK_HOST_TAG);
  const bindingJson = JSON.stringify(ASK_BINDING);
  return `(() => {
  if (window.top !== window.self) return;
  const ID = ${idJson};
  const MESSAGE = ${messageJson};
  const TAG = ${tagJson};
  const BINDING = ${bindingJson};

  const existing = globalThis.__tillerBanner;
  if (existing && existing.id === ID && existing.host && existing.host.isConnected) return;
  if (existing && typeof existing.remove === "function") {
    try { existing.remove(); } catch {}
  }

  let removed = false;
  let submitted = false;
  let collapsed = false;
  let docObserver = null;
  let rootObserver = null;

  const host = document.createElement(TAG);
  host.setAttribute("role", "region");
  host.setAttribute("aria-label", "Tiller prompt");

  const applyHostStyle = (isCollapsed) => {
    const s = host.style;
    s.setProperty("all", "initial", "important");
    s.setProperty("position", "fixed", "important");
    s.setProperty("left", "0", "important");
    s.setProperty("right", "0", "important");
    s.setProperty("bottom", "0", "important");
    s.setProperty("z-index", "2147483647", "important");
    s.setProperty("pointer-events", "none", "important");
    s.setProperty("display", "flex", "important");
    s.setProperty("justify-content", isCollapsed ? "flex-end" : "center", "important");
    s.setProperty("align-items", "flex-end", "important");
    s.setProperty("box-sizing", "border-box", "important");
    s.setProperty("padding", "0 16px 14px 16px", "important");
    s.setProperty("margin", "0", "important");
    s.setProperty("background", "transparent", "important");
    s.setProperty("border", "none", "important");
    s.setProperty("visibility", "visible", "important");
    s.setProperty("opacity", "1", "important");
  };
  applyHostStyle(false);

  const shadow = host.attachShadow({ mode: "closed" });

  const style = document.createElement("style");
  style.textContent = \`
    :host {
      color-scheme: light;
    }
    *, *::before, *::after {
      box-sizing: border-box;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    }
    .card {
      pointer-events: auto;
      width: min(680px, 100%);
      background: #FFFFFF;
      color: #0E161C;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      border: none;
      border-radius: 12px;
      padding: 13px 15px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      box-shadow: 0 12px 32px rgba(14, 22, 28, 0.22), 0 2px 8px rgba(14, 22, 28, 0.12);
    }
    .card[hidden], .pill[hidden] {
      display: none !important;
    }
    .top {
      display: flex;
      align-items: flex-start;
      gap: 12px;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      padding-top: 1px;
      font-size: 13px;
      font-weight: 600;
      line-height: 1.35;
      color: #52606D;
      user-select: none;
    }
    .brand svg {
      width: 18px;
      height: 18px;
      display: block;
      flex-shrink: 0;
    }
    .msg {
      flex: 1 1 auto;
      min-width: 0;
      margin: 0;
      font-size: 14px;
      line-height: 1.42;
      font-weight: 500;
      color: #0E161C;
      overflow-wrap: anywhere;
      max-height: 120px;
      overflow-y: auto;
    }
    .collapse {
      flex-shrink: 0;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: #52606D;
      font-size: 12px;
      font-weight: 500;
      line-height: 1;
      padding: 6px 8px;
      cursor: pointer;
    }
    .collapse:hover {
      background: #EEF2F6;
      color: #0E161C;
    }
    .actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .reply {
      flex: 1 1 200px;
      min-width: 140px;
      height: 34px;
      padding: 0 11px;
      border: none;
      border-radius: 8px;
      background: #F1F4F7;
      color: #0E161C;
      font-size: 13px;
      line-height: 34px;
      outline: none;
    }
    .reply::placeholder {
      color: #64748B;
    }
    .reply:focus {
      background: #E9EEF3;
      outline: 2px solid #C23B0A;
      outline-offset: 1px;
    }
    .buttons {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-left: auto;
    }
    .btn {
      height: 34px;
      padding: 0 14px;
      border: none;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 500;
      line-height: 1;
      cursor: pointer;
      white-space: nowrap;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .btn-secondary {
      background: #EEF2F6;
      color: #1E293B;
    }
    .btn-secondary:hover {
      background: #E2E8F0;
    }
    .btn-primary {
      background: #C23B0A;
      color: #FFFFFF;
      font-weight: 600;
    }
    .btn-primary:hover {
      background: #A73107;
    }
    .btn:focus-visible, .collapse:focus-visible, .pill:focus-visible {
      outline: 2px solid #C23B0A;
      outline-offset: 2px;
    }
    .pill {
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 8px 12px;
      border: none;
      border-radius: 10px;
      background: #FFFFFF;
      color: #0E161C;
      font-size: 13px;
      font-weight: 600;
      line-height: 1;
      cursor: pointer;
      box-shadow: 0 10px 26px rgba(14, 22, 28, 0.22), 0 2px 6px rgba(14, 22, 28, 0.12);
    }
    .pill:hover {
      background: #F8FAFC;
    }
    .pill svg {
      width: 16px;
      height: 16px;
      display: block;
      flex-shrink: 0;
    }
    .pill-hint {
      color: #52606D;
      font-weight: 500;
    }
  \`;

  const makeMark = () => {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 512 512");
    svg.setAttribute("width", "18");
    svg.setAttribute("height", "18");
    svg.setAttribute("aria-hidden", "true");
    const g = document.createElementNS(ns, "g");
    g.setAttribute("transform", "translate(87.51 144.02) scale(0.91)");
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute("d", "M0,0 L372,-92.75 L318,-13.29 L0,66 Z");
    p1.setAttribute("fill", "#FF5A1F");
    const p2 = document.createElementNS(ns, "path");
    p2.setAttribute("d", "M116,57.08 L232,28.16 L232,112 C232,222 202,300 140,340 L116,306 Z");
    p2.setAttribute("fill", "#0E161C");
    g.appendChild(p1);
    g.appendChild(p2);
    svg.appendChild(g);
    return svg;
  };

  const card = document.createElement("div");
  card.className = "card";

  const top = document.createElement("div");
  top.className = "top";

  const brand = document.createElement("span");
  brand.className = "brand";
  brand.appendChild(makeMark());
  const brandLabel = document.createElement("span");
  brandLabel.textContent = "Tiller";
  brand.appendChild(brandLabel);

  const msg = document.createElement("p");
  msg.className = "msg";
  msg.textContent = MESSAGE;

  const collapseBtn = document.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.className = "collapse";
  collapseBtn.textContent = "Collapse";

  top.appendChild(brand);
  top.appendChild(msg);
  top.appendChild(collapseBtn);

  const actions = document.createElement("div");
  actions.className = "actions";

  const replyInput = document.createElement("input");
  replyInput.type = "text";
  replyInput.className = "reply";
  replyInput.placeholder = "Optional note for the agent";
  replyInput.setAttribute("aria-label", "Optional note for the agent");
  replyInput.maxLength = ${MAX_REPLY_LENGTH};

  const buttons = document.createElement("div");
  buttons.className = "buttons";

  const cantBtn = document.createElement("button");
  cantBtn.type = "button";
  cantBtn.className = "btn btn-secondary";
  cantBtn.textContent = "I can't do this";

  const doneBtn = document.createElement("button");
  doneBtn.type = "button";
  doneBtn.className = "btn btn-primary";
  doneBtn.textContent = "Done";

  buttons.appendChild(cantBtn);
  buttons.appendChild(doneBtn);
  actions.appendChild(replyInput);
  actions.appendChild(buttons);

  card.appendChild(top);
  card.appendChild(actions);

  const expandBtn = document.createElement("button");
  expandBtn.type = "button";
  expandBtn.className = "pill";
  expandBtn.hidden = true;
  expandBtn.appendChild(makeMark());
  const expandBrand = document.createElement("span");
  expandBrand.textContent = "Tiller";
  const expandHint = document.createElement("span");
  expandHint.className = "pill-hint";
  expandHint.textContent = "Expand";
  expandBtn.appendChild(expandBrand);
  expandBtn.appendChild(expandHint);

  shadow.appendChild(style);
  shadow.appendChild(card);
  shadow.appendChild(expandBtn);

  const setCollapsed = (next) => {
    collapsed = !!next;
    card.hidden = collapsed;
    expandBtn.hidden = !collapsed;
    applyHostStyle(collapsed);
  };

  const remove = () => {
    if (removed) return;
    removed = true;
    if (docObserver) { try { docObserver.disconnect(); } catch {} docObserver = null; }
    if (rootObserver) { try { rootObserver.disconnect(); } catch {} rootObserver = null; }
    if (host.parentNode) { try { host.parentNode.removeChild(host); } catch {} }
    if (globalThis.__tillerBanner && globalThis.__tillerBanner.id === ID) {
      delete globalThis.__tillerBanner;
    }
  };

  const submit = (response) => {
    if (submitted) return;
    submitted = true;
    const reply = String(replyInput.value || "").trim().slice(0, ${MAX_REPLY_LENGTH});
    remove();
    try {
      const fn = globalThis[BINDING];
      if (typeof fn === "function") {
        fn(JSON.stringify({ id: ID, response, reply }));
      }
    } catch {}
  };

  doneBtn.addEventListener("click", () => submit("done"));
  cantBtn.addEventListener("click", () => submit("cant"));
  collapseBtn.addEventListener("click", () => setCollapsed(true));
  expandBtn.addEventListener("click", () => setCollapsed(false));

  for (const evt of ["keydown", "keypress", "keyup"]) {
    replyInput.addEventListener(evt, (e) => {
      e.stopPropagation();
      if (evt === "keydown" && e.key === "Enter") {
        e.preventDefault();
        submit("done");
      }
    });
  }

  const mount = () => {
    if (removed) return;
    const root = document.documentElement;
    if (!root) return;
    if (!host.isConnected) root.appendChild(host);
    if (!rootObserver) {
      try {
        rootObserver = new MutationObserver(() => {
          if (!removed && document.documentElement && !host.isConnected) {
            document.documentElement.appendChild(host);
          }
        });
        rootObserver.observe(root, { childList: true });
      } catch {}
    }
  };

  if (document.documentElement) {
    mount();
  } else {
    try {
      docObserver = new MutationObserver(() => {
        if (document.documentElement) {
          try { docObserver.disconnect(); } catch {}
          docObserver = null;
          mount();
        }
      });
      docObserver.observe(document, { childList: true });
    } catch {}
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  }

  globalThis.__tillerBanner = {
    id: ID,
    host,
    remove,
    setReply: (text) => { replyInput.value = String(text ?? ""); },
    buttonRect: (which) => {
      const el = which === "done" ? doneBtn
        : which === "cant" ? cantBtn
        : which === "collapse" ? collapseBtn
        : which === "expand" ? expandBtn
        : which === "reply" ? replyInput
        : null;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
    },
  };
})();`;
}

export const REMOVE_BANNER_SOURCE = `(() => {
  try { globalThis.__tillerBanner?.remove?.(); } catch {}
})();`;
