// Hyprland window placement for Tiller's headed Chromium window.
// Keeps the browser hidden on special:tiller until explicitly shown on the
// built-in laptop display.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export const SPECIAL_WORKSPACE = "special:tiller";
export const DEFAULT_WINDOW_CLASS = "tiller";

export interface HyprClient {
  address: string;
  pid: number;
  class: string;
  initialClass?: string;
  title: string;
  mapped?: boolean;
  hidden?: boolean;
  monitor: number;
  workspace: { id: number; name: string };
}

export interface HyprMonitor {
  id: number;
  name: string;
  x: number;
  y: number;
  disabled?: boolean;
  activeWorkspace: { id: number; name: string };
  specialWorkspace?: { id: number; name: string };
}

export interface HyprDriver {
  available(): boolean;
  clients(): HyprClient[];
  monitors(): HyprMonitor[];
  dispatch(luaExpr: string): void;
  eval(luaExpr: string): void;
}

export interface WindowStatus {
  visible: boolean;
  workspace: string | number;
  monitor?: string;
  address?: string;
  moved?: number;
}

export function isHeadlessEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.TILLER_HEADLESS ?? "").trim().toLowerCase();
  if (flag === "1" || flag === "true" || flag === "yes") return true;
  if (flag === "0" || flag === "false" || flag === "no") return false;
  return !env.WAYLAND_DISPLAY && !env.DISPLAY;
}

export function windowClassFor(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.TILLER_WINDOW_CLASS ?? "").trim();
  if (explicit && /^[a-zA-Z0-9._-]+$/.test(explicit)) return explicit;
  if (env.TILLER_HOME) {
    const digest = createHash("sha256").update(env.TILLER_HOME).digest("hex").slice(0, 8);
    return `tiller-${digest}`;
  }
  return DEFAULT_WINDOW_CLASS;
}

export function isBuiltInMonitor(name: string): boolean {
  return /^(eDP|LVDS|DSI)-/i.test(name);
}

export function isValidAddress(address: string): boolean {
  return /^0x[0-9a-f]+$/i.test(address);
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeLuaString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function ruleNameFor(windowClass: string): string {
  return windowClass === DEFAULT_WINDOW_CLASS ? "tiller-hidden" : `tiller-hidden-${windowClass}`;
}

export function createHyprDriver(env: NodeJS.ProcessEnv = process.env): HyprDriver {
  const run = (args: string[]) =>
    execFileSync("hyprctl", args, { encoding: "utf8", timeout: 2500, env });
  return {
    available() {
      if (!env.HYPRLAND_INSTANCE_SIGNATURE) return false;
      try {
        run(["-j", "monitors"]);
        return true;
      } catch {
        return false;
      }
    },
    clients() {
      return JSON.parse(run(["-j", "clients"])) as HyprClient[];
    },
    monitors() {
      return JSON.parse(run(["-j", "monitors"])) as HyprMonitor[];
    },
    dispatch(luaExpr: string) {
      run(["dispatch", luaExpr]);
    },
    eval(luaExpr: string) {
      run(["eval", luaExpr]);
    },
  };
}

function readParentPid(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return undefined;
    const fields = stat.slice(closeParen + 2).split(" ");
    const ppid = Number(fields[1]);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
  } catch {
    return undefined;
  }
}

export function isPidInTree(
  candidatePid: number,
  rootPid: number,
  parentLookup: (pid: number) => number | undefined = readParentPid,
): boolean {
  if (!Number.isInteger(candidatePid) || candidatePid <= 0) return false;
  if (!Number.isInteger(rootPid) || rootPid <= 0) return false;
  let current: number | undefined = candidatePid;
  const visited = new Set<number>();
  for (let depth = 0; depth < 16 && current && !visited.has(current); depth++) {
    if (current === rootPid) return true;
    visited.add(current);
    current = parentLookup(current);
  }
  return false;
}

export function installHiddenRule(
  windowClass: string,
  driver: HyprDriver = createHyprDriver(),
  workspace = SPECIAL_WORKSPACE,
): boolean {
  if (!driver.available()) return false;
  const name = escapeLuaString(ruleNameFor(windowClass));
  const pattern = escapeLuaString(`^${escapeRegexLiteral(windowClass)}$`);
  const ws = escapeLuaString(`${workspace} silent`);
  const lua = [
    "hl.window_rule({",
    `  name = "${name}",`,
    "  enabled = true,",
    `  match = { class = "${pattern}" },`,
    `  workspace = "${ws}",`,
    "  no_initial_focus = true,",
    "  focus_on_activate = false,",
    '  suppress_event = "maximize activate activatefocus",',
    "})",
  ].join("\n");
  try {
    driver.eval(lua);
    return true;
  } catch {
    return false;
  }
}

export function removeHiddenRule(
  windowClass: string,
  driver: HyprDriver = createHyprDriver(),
): boolean {
  if (!driver.available()) return false;
  const name = escapeLuaString(ruleNameFor(windowClass));
  try {
    driver.eval(`hl.window_rule({ name = "${name}", enabled = false })`);
    return true;
  } catch {
    return false;
  }
}

export function findBrowserWindows(
  pid: number | undefined,
  windowClass: string,
  driver: HyprDriver = createHyprDriver(),
  parentLookup: (pid: number) => number | undefined = readParentPid,
): HyprClient[] {
  const clients = driver.clients();
  if (pid && pid > 0) {
    const byPid = clients.filter((c) => isPidInTree(c.pid, pid, parentLookup));
    if (byPid.length) return byPid;
  }
  return clients.filter((c) => c.class === windowClass || c.initialClass === windowClass);
}

export async function waitForBrowserWindows(
  pid: number | undefined,
  windowClass: string,
  driver: HyprDriver = createHyprDriver(),
  timeoutMs = 5000,
): Promise<HyprClient[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = findBrowserWindows(pid, windowClass, driver);
    if (found.length) return found;
    if (Date.now() >= deadline) return [];
    await delay(80);
  }
}

export function findBuiltInMonitor(driver: HyprDriver = createHyprDriver()): HyprMonitor {
  const monitor = driver.monitors().find((m) => !m.disabled && isBuiltInMonitor(m.name));
  if (!monitor) throw new Error("No built-in display available.");
  return monitor;
}

export function isWindowHidden(client: HyprClient, workspace = SPECIAL_WORKSPACE): boolean {
  return client.workspace?.name === workspace;
}

export async function showBrowserWindow(
  pid: number | undefined,
  windowClass: string,
  driver: HyprDriver = createHyprDriver(),
): Promise<WindowStatus> {
  if (!driver.available()) {
    throw new Error("Hyprland window manager is not available.");
  }
  const windows = await waitForBrowserWindows(pid, windowClass, driver, 5000);
  if (!windows.length) {
    throw new Error("Tiller browser window was not found.");
  }
  const target = windows[0];
  if (!isValidAddress(target.address)) {
    throw new Error("Invalid browser window address.");
  }
  const monitor = findBuiltInMonitor(driver);
  const wsId = monitor.activeWorkspace.id;
  const wsName = wsId > 0 ? String(wsId) : monitor.activeWorkspace.name;
  if (!wsName) throw new Error("No active workspace found on built-in display.");

  const onTarget = target.monitor === monitor.id && (
    (wsId > 0 && target.workspace.id === wsId) || target.workspace.name === wsName
  );
  if (!onTarget) {
    const move = `hl.dsp.window.move({workspace="${escapeLuaString(wsName)}",follow=false,window="address:${target.address}"})`;
    driver.dispatch(move);
  }
  const focus = `hl.dsp.focus({window="address:${target.address}"})`;
  driver.dispatch(focus);

  return {
    visible: true,
    monitor: monitor.name,
    workspace: wsId > 0 ? wsId : wsName,
    address: target.address,
  };
}

export function hideBrowserWindows(
  pid: number | undefined,
  windowClass: string,
  driver: HyprDriver = createHyprDriver(),
  workspace = SPECIAL_WORKSPACE,
): WindowStatus {
  if (!driver.available()) {
    return { visible: false, workspace, moved: 0 };
  }
  const windows = findBrowserWindows(pid, windowClass, driver);
  let moved = 0;
  for (const win of windows) {
    if (!isValidAddress(win.address)) continue;
    if (isWindowHidden(win, workspace)) continue;
    const move = `hl.dsp.window.move({workspace="${escapeLuaString(workspace)}",follow=false,window="address:${win.address}"})`;
    driver.dispatch(move);
    moved++;
  }
  return {
    visible: false,
    workspace,
    address: windows[0]?.address,
    moved,
  };
}

export async function toggleBrowserWindow(
  pid: number | undefined,
  windowClass: string,
  driver: HyprDriver = createHyprDriver(),
  workspace = SPECIAL_WORKSPACE,
): Promise<WindowStatus> {
  if (!driver.available()) {
    throw new Error("Hyprland window manager is not available.");
  }
  const windows = await waitForBrowserWindows(pid, windowClass, driver, 5000);
  if (!windows.length) {
    throw new Error("Tiller browser window was not found.");
  }
  const anyVisible = windows.some((w) => !isWindowHidden(w, workspace));
  if (anyVisible) {
    return hideBrowserWindows(pid, windowClass, driver, workspace);
  }
  return showBrowserWindow(pid, windowClass, driver);
}

export function closeWindowByAddress(
  address: string,
  driver: HyprDriver = createHyprDriver(),
): boolean {
  if (!isValidAddress(address) || !driver.available()) return false;
  driver.dispatch(`hl.dsp.window.close({window="address:${address}"})`);
  return true;
}
