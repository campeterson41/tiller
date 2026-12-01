// Starts the Chromium that Tiller drives.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, openSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { Cdp } from "./cdp.ts";
import type { Paths } from "./paths.ts";
import { isHeadlessEnv, windowClassFor } from "./window.ts";

export interface LaunchOptions {
  headed?: boolean;
  windowClass?: string;
  width?: number;
  height?: number;
  gpu?: boolean;
  extraFlags?: string[];
}

export interface Launched {
  cdp: Cdp;
  process: ChildProcess;
  product: string;
  headed: boolean;
  windowClass: string;
}

const MACOS_CHROMIUM_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

export function findChromium(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string {
  if (env.TILLER_CHROMIUM) return env.TILLER_CHROMIUM;
  // Prefer a user-managed wrapper when present (for custom graphics/driver flags).
  const wrapper = join(homedir(), ".local/bin/chromium");
  if (exists(wrapper)) return wrapper;
  const candidates = ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"];
  for (const dir of (env.PATH ?? "").split(":")) {
    for (const name of candidates) {
      if (dir && exists(join(dir, name))) return join(dir, name);
    }
  }
  if (platform === "darwin") {
    for (const appBinary of MACOS_CHROMIUM_CANDIDATES) {
      if (exists(appBinary)) return appBinary;
    }
  }
  throw new Error("No Chromium found. Set TILLER_CHROMIUM to the browser binary.");
}

/**
 * Extensions are disabled by default. Set TILLER_EXTENSIONS to a comma-separated
 * list of unpacked extension directories to keep specific extensions loaded.
 */
function extensionFlags(env: NodeJS.ProcessEnv): string[] {
  const configured = (env.TILLER_EXTENSIONS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry && existsSync(join(entry, "manifest.json")));
  if (!env.TILLER_HOME && configured.length) {
    const list = configured.join(",");
    return [`--disable-extensions-except=${list}`, `--load-extension=${list}`];
  }
  return ["--disable-extensions"];
}

export function gpuEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !["0", "false", "off", "no"].includes((env.TILLER_GPU ?? "").trim().toLowerCase());
}

export async function launchChromium(paths: Paths, options: LaunchOptions = {}): Promise<Launched> {
  const binary = findChromium();
  const headed = options.headed ?? !isHeadlessEnv();
  const windowClass = options.windowClass ?? windowClassFor();
  const width = options.width ?? 1440;
  const height = options.height ?? 900;
  const flags = [
    "--remote-debugging-pipe",
    `--user-data-dir=${paths.profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    `--window-size=${width},${height}`,
    "--mute-audio",
    "--disable-sync",
    "--disable-component-update",
    "--disable-breakpad",
    "--disable-default-apps",
    "--disable-popup-blocking",
    "--disable-prompt-on-repost",
    "--disable-hang-monitor",
    "--no-pings",
    // Don't report navigator.webdriver = true. Tiller drives the user's own
    // accounts, and sites treat that flag as a bot signal and block sign-in.
    "--disable-blink-features=AutomationControlled",
    // Keep background tabs running at full speed: many agents share one browser.
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion,PrivacySandboxSettings4",
    ...extensionFlags(process.env),
  ];
  if (headed) flags.push(`--class=${windowClass}`);
  else flags.push("--headless=new");
  if (process.platform === "darwin") {
    flags.push("--use-mock-keychain", "--password-store=basic");
  }
  // GPU is on by default so pages get WebGL like a normal browser (sites treat
  // a missing WebGL as a bot signal). On the Dell, ~/.local/bin/chromium pins
  // Mesa (Intel) GL, so the discrete GPU stays asleep. TILLER_GPU=0 turns it off.
  if (!(options.gpu ?? gpuEnabled())) flags.push("--disable-gpu");
  if (options.extraFlags) flags.push(...options.extraFlags);
  flags.push("about:blank");

  const logFd = openSync(join(paths.state, "chromium.log"), "a");
  const child = spawn(binary, flags, {
    stdio: ["ignore", logFd, logFd, "pipe", "pipe"],
    env: { ...process.env, TMPDIR: process.env.TILLER_TMPDIR || "/tmp" },
  });
  closeSync(logFd);
  const cdp = new Cdp(child.stdio[4] as Readable, child.stdio[3] as Writable);

  const exited = new Promise<never>((_, reject) => {
    child.once("exit", (code) => reject(new Error(`Chromium exited during startup (code ${code}); see ${join(paths.state, "chromium.log")}`)));
    child.once("error", (error) => reject(error));
  });
  const version = await Promise.race([cdp.send("Browser.getVersion"), exited]);
  const product: string = version.product ?? "Chrome/0";
  return { cdp, process: child, product, headed, windowClass };
}
