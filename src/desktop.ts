// Generates and installs the Tiller desktop entry for application launchers.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_WINDOW_CLASS } from "./window.ts";

export interface DesktopEntryOptions {
  execPath?: string;
  iconPath?: string;
  windowClass?: string;
}

export interface InstallDesktopOptions extends DesktopEntryOptions {
  dir?: string;
}

export interface InstallDesktopResult {
  path: string;
  exec: string;
  icon: string;
}

function defaultExecPath(): string {
  return fileURLToPath(new URL("../bin/tiller", import.meta.url));
}

function defaultIconPath(): string {
  const png = fileURLToPath(new URL("../assets/tiller-app-icon.png", import.meta.url));
  if (existsSync(png)) return png;
  return fileURLToPath(new URL("../assets/tiller-app-icon.svg", import.meta.url));
}

function quoteExecArg(value: string): string {
  if (!/[\s"'\\`$]/.test(value)) return value;
  const escaped = value.replace(/([\\"`$])/g, "\\$1");
  return `"${escaped}"`;
}

export function renderDesktopEntry(options: DesktopEntryOptions = {}): string {
  const execPath = resolve(options.execPath || defaultExecPath());
  const iconPath = resolve(options.iconPath || defaultIconPath());
  const windowClass = options.windowClass || DEFAULT_WINDOW_CLASS;
  return [
    "[Desktop Entry]",
    "Version=1.0",
    "Type=Application",
    "Name=Tiller",
    "Comment=Agent browser",
    `Exec=${quoteExecArg(execPath)} toggle`,
    `Icon=${iconPath}`,
    "Terminal=false",
    "Categories=Network;WebBrowser;",
    "Keywords=browser;agent;ai;chromium;tiller;",
    `StartupWMClass=${windowClass}`,
    "StartupNotify=false",
    "",
  ].join("\n");
}

export function defaultApplicationsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_DATA_HOME || join(homedir(), ".local/share"), "applications");
}

export function installDesktopEntry(
  options: InstallDesktopOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): InstallDesktopResult {
  const execPath = resolve(options.execPath || defaultExecPath());
  const iconPath = resolve(options.iconPath || defaultIconPath());
  const dir = resolve(options.dir || defaultApplicationsDir(env));
  mkdirSync(dir, { recursive: true });
  const target = join(dir, "tiller.desktop");
  const content = renderDesktopEntry({ execPath, iconPath, windowClass: options.windowClass });
  writeFileSync(target, content, { mode: 0o644 });
  return { path: target, exec: `${quoteExecArg(execPath)} toggle`, icon: iconPath };
}

export function installDesktopCommand(args: string[]): InstallDesktopResult {
  const options: InstallDesktopOptions = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dir") {
      const value = args[++i];
      if (!value) throw new Error("Missing path after --dir");
      options.dir = value;
    } else if (arg === "--exec") {
      const value = args[++i];
      if (!value) throw new Error("Missing path after --exec");
      options.execPath = value;
    } else if (arg === "--icon") {
      const value = args[++i];
      if (!value) throw new Error("Missing path after --icon");
      options.iconPath = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return installDesktopEntry(options);
}
