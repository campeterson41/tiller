// A short-lived loopback page identifies the new task window to the compositor
// and closes it automatically if no agent claims it within two minutes.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  closeWindowByAddress,
  createHyprDriver,
  findBuiltInMonitor,
  isValidAddress,
  type HyprClient,
  type HyprDriver,
} from "./window.ts";

export const DEFAULT_AUTOCLOSE_MS = 120_000;

export function parseAutoCloseMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TILLER_PROFILE_AUTOCLOSE_MS;
  if (!raw) return DEFAULT_AUTOCLOSE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : DEFAULT_AUTOCLOSE_MS;
}

export function isMarkerTitle(expectedTitle: string): boolean {
  return /^Tiller [0-9a-f-]{8,} - Chromium$/i.test(expectedTitle);
}

export function isUnclaimedMarkerWindow(
  client: HyprClient,
  address: string,
  expectedTitle: string,
): boolean {
  if (!isValidAddress(address) || !isMarkerTitle(expectedTitle)) return false;
  return (
    client.address === address &&
    client.class === "chromium" &&
    client.title === expectedTitle
  );
}

export function closeIfUnclaimed(
  address: string,
  expectedTitle: string,
  driver: HyprDriver = createHyprDriver(),
): boolean {
  if (!isValidAddress(address) || !isMarkerTitle(expectedTitle) || !driver.available()) {
    return false;
  }
  const match = driver.clients().find((w) => isUnclaimedMarkerWindow(w, address, expectedTitle));
  if (!match) return false;
  return closeWindowByAddress(address, driver);
}

export function scheduleMarkerAutoClose(
  address: string,
  expectedTitle: string,
  delayMs: number = DEFAULT_AUTOCLOSE_MS,
  driver: HyprDriver = createHyprDriver(),
  onDone?: (closed: boolean) => void,
): NodeJS.Timeout {
  // Intentionally kept referenced so the detached marker outlives the CLI and
  // closes an abandoned window once the timeout expires.
  return setTimeout(() => {
    let closed = false;
    try {
      closed = closeIfUnclaimed(address, expectedTitle, driver);
    } catch {
      closed = false;
    }
    onDone?.(closed);
  }, delayMs);
}

function runProfileMarker(): void {
  const driver = createHyprDriver();
  const key = randomUUID();
  const title = "Tiller " + key;
  const expectedTitle = title + " - Chromium";
  const previous = new Set(driver.clients().map((w) => w.address));
  const display = findBuiltInMonitor(driver);
  let marker = "";
  let placing: Promise<{ address: string; expectedTitle: string } | null> | undefined;

  async function place(): Promise<{ address: string; expectedTitle: string } | null> {
    for (let i = 0; i < 30; i++) {
      const windows = driver.clients().filter((w) =>
        w.class === "chromium" &&
        w.title === expectedTitle &&
        !previous.has(w.address),
      );
      if (windows.length === 1) {
        const win = windows[0];
        const monitor = findBuiltInMonitor(driver);
        const workspaces = JSON.parse(
          // Keep workspace selection consistent with prior behavior.
          (await import("node:child_process")).execFileSync("hyprctl", ["-j", "workspaces"], {
            encoding: "utf8",
            timeout: 2000,
          }),
        ) as Array<{ id: number; monitor: string }>;
        const workspace = workspaces.find((w) =>
          w.monitor === monitor.name && w.id > 0 && w.id !== monitor.activeWorkspace.id,
        )?.id ?? monitor.activeWorkspace.id;
        if (!isValidAddress(win.address) || !Number.isInteger(workspace)) return null;
        if (win.workspace.id !== workspace) {
          const move = `hl.dsp.window.move({workspace="${workspace}",follow=false,window="address:${win.address}"})`;
          driver.dispatch(move);
        }
        await wait(100);
        const verified = driver.clients().some((w) =>
          w.address === win.address &&
          w.title === expectedTitle &&
          w.monitor === monitor.id &&
          w.workspace.id === workspace,
        );
        return verified ? { address: win.address, expectedTitle } : null;
      }
      await wait(100);
    }
    return null;
  }

  const startupTimer = setTimeout(() => {
    server.close();
    process.exit(0);
  }, 20_000);
  startupTimer.unref();

  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    if (request.method === "GET" && request.url === "/" + key) {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(`<!doctype html><title>${title}</title><h1>Placing task window</h1>
        <script>fetch("/${key}/place").then(r => document.querySelector("h1").textContent =
          r.ok ? "Tiller workspace ready" : "Could not verify task display")</script>`);
    } else if (request.method === "GET" && request.url === "/" + key + "/place") {
      clearTimeout(startupTimer);
      placing ??= place().catch(() => null);
      const placed = await placing;
      response.writeHead(placed ? 200 : 409).end();
      process.send?.(
        placed
          ? { monitor: display.name, marker, title }
          : { error: "Could not place the unique task window on the laptop display" },
      );
      server.close();
      if (placed) {
        scheduleMarkerAutoClose(
          placed.address,
          placed.expectedTitle,
          parseAutoCloseMs(),
          driver,
          () => process.exit(0),
        );
      } else {
        process.exit(0);
      }
    } else {
      response.writeHead(404).end();
    }
  });

  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("Unable to start task marker");
    marker = `http://127.0.0.1:${addr.port}/${key}`;
    const browser = spawn(
      join(homedir(), ".local/bin/chromium"),
      ["--new-window", `--window-position=${display.x + 24},${display.y + 32}`, marker],
      { detached: true, stdio: "ignore" },
    );
    browser.on("error", () => {
      clearTimeout(startupTimer);
      process.send?.({ error: "Could not launch the regular Chromium wrapper" });
      server.close();
      process.exit(0);
    });
    browser.unref();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runProfileMarker();
}
