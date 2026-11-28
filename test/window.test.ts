import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_WINDOW_CLASS,
  SPECIAL_WORKSPACE,
  findBrowserWindows,
  hideBrowserWindows,
  installHiddenRule,
  isHeadlessEnv,
  isPidInTree,
  removeHiddenRule,
  showBrowserWindow,
  toggleBrowserWindow,
  windowClassFor,
  type HyprClient,
  type HyprDriver,
  type HyprMonitor,
} from "../src/window.ts";
import { installDesktopEntry, renderDesktopEntry } from "../src/desktop.ts";
import { findChromium } from "../src/launch.ts";
import { daemonArgv } from "../src/client.ts";
import {
  DEFAULT_AUTOCLOSE_MS,
  closeIfUnclaimed,
  parseAutoCloseMs,
  scheduleMarkerAutoClose,
} from "../src/profile-marker.ts";

function fakeDriver(initial: {
  available?: boolean;
  clients?: HyprClient[];
  monitors?: HyprMonitor[];
}) {
  const dispatches: string[] = [];
  const evals: string[] = [];
  let clients = initial.clients ?? [];
  const monitors = initial.monitors ?? [];
  const driver: HyprDriver = {
    available: () => initial.available ?? true,
    clients: () => clients,
    monitors: () => monitors,
    dispatch(expr: string) {
      dispatches.push(expr);
    },
    eval(expr: string) {
      evals.push(expr);
    },
  };
  return {
    driver,
    dispatches,
    evals,
    setClients(next: HyprClient[]) {
      clients = next;
    },
  };
}

test("isHeadlessEnv and windowClassFor follow env overrides and isolation", () => {
  assert.equal(isHeadlessEnv({ TILLER_HEADLESS: "1", WAYLAND_DISPLAY: "wayland-1" }), true);
  assert.equal(isHeadlessEnv({ TILLER_HEADLESS: "0" }), false);
  assert.equal(isHeadlessEnv({ WAYLAND_DISPLAY: "wayland-1" }), false);
  assert.equal(isHeadlessEnv({}), true);

  assert.equal(windowClassFor({}), DEFAULT_WINDOW_CLASS);
  assert.equal(windowClassFor({ TILLER_WINDOW_CLASS: "custom-tiller" }), "custom-tiller");
  const isolated = windowClassFor({ TILLER_HOME: "/tmp/tiller-isolated-test" });
  assert.match(isolated, /^tiller-[0-9a-f]{8}$/);
  assert.notEqual(isolated, DEFAULT_WINDOW_CLASS);
});

test("isPidInTree and findBrowserWindows match by PID tree before class fallback", () => {
  const parents = new Map<number, number>([
    [300, 200],
    [200, 100],
  ]);
  const lookup = (pid: number) => parents.get(pid);
  assert.equal(isPidInTree(300, 100, lookup), true);
  assert.equal(isPidInTree(200, 100, lookup), true);
  assert.equal(isPidInTree(999, 100, lookup), false);

  const mock = fakeDriver({
    clients: [
      {
        address: "0x1111",
        pid: 300,
        class: "chromium",
        title: "Agent Tab",
        monitor: 0,
        workspace: { id: -98, name: SPECIAL_WORKSPACE },
      },
      {
        address: "0x2222",
        pid: 999,
        class: "tiller",
        title: "Other Window",
        monitor: 0,
        workspace: { id: 1, name: "1" },
      },
    ],
  });
  const byPid = findBrowserWindows(100, "tiller", mock.driver, lookup);
  assert.deepEqual(byPid.map((w) => w.address), ["0x1111"]);

  const byClass = findBrowserWindows(555, "tiller", mock.driver, lookup);
  assert.deepEqual(byClass.map((w) => w.address), ["0x2222"]);
});

test("installHiddenRule, show, hide, and toggle target built-in laptop display and special:tiller", async () => {
  const mock = fakeDriver({
    monitors: [
      { id: 1, name: "DP-1", x: 1920, y: 0, activeWorkspace: { id: 2, name: "2" } },
      { id: 0, name: "eDP-1", x: 0, y: 0, activeWorkspace: { id: 1, name: "1" } },
    ],
    clients: [
      {
        address: "0xabc123",
        pid: 4242,
        class: "tiller",
        initialClass: "tiller",
        title: "about:blank - Chromium",
        monitor: 0,
        workspace: { id: -98, name: SPECIAL_WORKSPACE },
      },
    ],
  });

  assert.equal(installHiddenRule("tiller", mock.driver), true);
  assert.equal(mock.evals.length, 1);
  assert.match(mock.evals[0], /name = "tiller-hidden"/);
  assert.match(mock.evals[0], /workspace = "special:tiller silent"/);
  assert.match(mock.evals[0], /no_initial_focus = true/);

  // Toggle while hidden -> moves to built-in eDP-1 workspace 1 and focuses it.
  const shown = await toggleBrowserWindow(4242, "tiller", mock.driver);
  assert.equal(shown.visible, true);
  assert.equal(shown.monitor, "eDP-1");
  assert.equal(shown.workspace, 1);
  assert.equal(mock.dispatches.length, 2);
  assert.match(mock.dispatches[0], /hl\.dsp\.window\.move\(\{workspace="1",follow=false,window="address:0xabc123"\}\)/);
  assert.match(mock.dispatches[1], /hl\.dsp\.focus\(\{window="address:0xabc123"\}\)/);

  // Now simulate window visible on eDP-1 workspace 1. Toggle -> hides back to special:tiller.
  mock.setClients([
    {
      address: "0xabc123",
      pid: 4242,
      class: "tiller",
      initialClass: "tiller",
      title: "about:blank - Chromium",
      monitor: 0,
      workspace: { id: 1, name: "1" },
    },
  ]);
  const hidden = await toggleBrowserWindow(4242, "tiller", mock.driver);
  assert.equal(hidden.visible, false);
  assert.equal(hidden.workspace, SPECIAL_WORKSPACE);
  assert.equal(hidden.moved, 1);
  assert.match(mock.dispatches[2], /hl\.dsp\.window\.move\(\{workspace="special:tiller",follow=false,window="address:0xabc123"\}\)/);

  // Hide when already hidden -> no extra dispatch.
  mock.setClients([
    {
      address: "0xabc123",
      pid: 4242,
      class: "tiller",
      initialClass: "tiller",
      title: "about:blank - Chromium",
      monitor: 0,
      workspace: { id: -98, name: SPECIAL_WORKSPACE },
    },
  ]);
  const noopHide = hideBrowserWindows(4242, "tiller", mock.driver);
  assert.equal(noopHide.moved, 0);
  assert.equal(mock.dispatches.length, 3);

  assert.equal(removeHiddenRule("tiller-deadbeef", mock.driver), true);
  assert.match(mock.evals[1], /name = "tiller-hidden-tiller-deadbeef", enabled = false/);

  // Never falls back to an external monitor when no built-in display exists.
  const externalOnly = fakeDriver({
    monitors: [{ id: 1, name: "DP-1", x: 0, y: 0, activeWorkspace: { id: 1, name: "1" } }],
    clients: [
      {
        address: "0xabc123",
        pid: 4242,
        class: "tiller",
        title: "about:blank - Chromium",
        monitor: 1,
        workspace: { id: -98, name: SPECIAL_WORKSPACE },
      },
    ],
  });
  await assert.rejects(showBrowserWindow(4242, "tiller", externalOnly.driver), /No built-in display/);
});

test("desktop entry generator and CLI install-desktop write a valid launcher file into a temp dir", async () => {
  const rendered = renderDesktopEntry({ execPath: "/opt/tiller/bin/tiller", iconPath: "/opt/tiller/icon.png" });
  assert.match(rendered, /^\[Desktop Entry\]/m);
  assert.match(rendered, /^Name=Tiller$/m);
  assert.match(rendered, /^Comment=Agent browser$/m);
  assert.match(rendered, /^Exec=\/opt\/tiller\/bin\/tiller toggle$/m);
  assert.match(rendered, /^Icon=\/opt\/tiller\/icon\.png$/m);
  assert.match(rendered, /^StartupWMClass=tiller$/m);

  const dir = await mkdtemp(join(tmpdir(), "tiller-desktop-"));
  try {
    const installed = installDesktopEntry({ dir });
    assert.equal(installed.path, join(dir, "tiller.desktop"));
    const contents = await readFile(installed.path, "utf8");
    assert.match(contents, /Exec=.*bin\/tiller toggle/);
    assert.match(contents, /Icon=.*assets\/tiller-app-icon\.(png|svg)/);

    const cliDir = join(dir, "cli");
    const stdout = (await promisify(execFile)("./bin/tiller", ["install-desktop", "--dir", cliDir], {
      timeout: 10000,
    })).stdout;
    const reply = JSON.parse(stdout);
    assert.equal(reply.path, join(cliDir, "tiller.desktop"));
    const cliFile = await readFile(reply.path, "utf8");
    assert.match(cliFile, /^Name=Tiller$/m);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("profile marker auto-close closes only an unclaimed marker window matching exact address and title", async () => {
  assert.equal(parseAutoCloseMs({}), DEFAULT_AUTOCLOSE_MS);
  assert.equal(parseAutoCloseMs({ TILLER_PROFILE_AUTOCLOSE_MS: "5000" }), 5000);
  assert.equal(parseAutoCloseMs({ TILLER_PROFILE_AUTOCLOSE_MS: "bad" }), DEFAULT_AUTOCLOSE_MS);

  const markerTitle = "Tiller 12345678-1234-4234-8234-1234567890ab - Chromium";
  const otherWindow: HyprClient = {
    address: "0xdead01",
    pid: 101,
    class: "chromium",
    title: "Inbox - Chromium",
    monitor: 0,
    workspace: { id: 1, name: "1" },
  };
  const markerWindow: HyprClient = {
    address: "0xbeef02",
    pid: 101,
    class: "chromium",
    title: markerTitle,
    monitor: 0,
    workspace: { id: 1, name: "1" },
  };

  // Unclaimed marker still showing exact one-time title -> closed by exact address.
  const unclaimed = fakeDriver({ clients: [otherWindow, markerWindow] });
  assert.equal(closeIfUnclaimed("0xbeef02", markerTitle, unclaimed.driver), true);
  assert.deepEqual(unclaimed.dispatches, ['hl.dsp.window.close({window="address:0xbeef02"})']);

  // Claimed marker (navigated so title changed) -> never closed.
  const claimed = fakeDriver({
    clients: [otherWindow, { ...markerWindow, title: "Dashboard - Chromium" }],
  });
  assert.equal(closeIfUnclaimed("0xbeef02", markerTitle, claimed.driver), false);
  assert.deepEqual(claimed.dispatches, []);

  // Different address or non-chromium class -> never closed.
  const wrongClass = fakeDriver({
    clients: [{ ...markerWindow, class: "firefox" }],
  });
  assert.equal(closeIfUnclaimed("0xbeef02", markerTitle, wrongClass.driver), false);
  assert.equal(closeIfUnclaimed("0xdead01", markerTitle, unclaimed.driver), false);
  assert.equal(closeIfUnclaimed("not-an-addr", markerTitle, unclaimed.driver), false);

  // Timer fires and closes unclaimed window.
  const timed = fakeDriver({ clients: [otherWindow, markerWindow] });
  const closed = await new Promise<boolean>((resolve) => {
    scheduleMarkerAutoClose("0xbeef02", markerTitle, 30, timed.driver, resolve);
  });
  assert.equal(closed, true);
  assert.deepEqual(timed.dispatches, ['hl.dsp.window.close({window="address:0xbeef02"})']);
});

test("headless daemon reports clear show/hide behavior and stays healthy across commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "tiller-headless-cmd-"));
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<title>Headless Check</title><h1>OK</h1>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cli = async (...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)("./bin/tiller", args, {
          env: { ...process.env, TILLER_HOME: root, TILLER_HEADLESS: "1" },
          timeout: 20000,
        })
      ).stdout,
    );
  try {
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const page = await cli("open", url);
    assert.equal(page.title, "Headless Check");
    const hideRes = await cli("hide");
    assert.equal(hideRes.visible, false);
    assert.equal(hideRes.headless, true);
    await assert.rejects(cli("show", page.tab), /headless mode/);
    await assert.rejects(cli("toggle"), /headless mode/);
  } finally {
    try {
      await cli("stop");
    } finally {
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("findChromium supports macOS app bundles and daemonArgv falls back when flock is absent", () => {
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  assert.equal(
    findChromium({ PATH: "" }, "darwin", (p) => p === macChrome),
    macChrome,
  );
  assert.equal(
    findChromium({ TILLER_CHROMIUM: "/custom/chrome", PATH: "" }, "darwin", () => false),
    "/custom/chrome",
  );
  assert.throws(
    () => findChromium({ PATH: "" }, "linux", () => false),
    /No Chromium found/,
  );

  const withoutFlock = daemonArgv("/app/daemon.ts", "/tmp/daemon.lock", { PATH: "" }, "/usr/bin/node", () => false);
  assert.deepEqual(withoutFlock, ["/usr/bin/node", "/app/daemon.ts", "--self-lock", "/tmp/daemon.lock"]);

  const withFlock = daemonArgv("/app/daemon.ts", "/tmp/daemon.lock", { PATH: "/usr/bin" }, "/usr/bin/node", (p) => p === "/usr/bin/flock");
  assert.deepEqual(withFlock, ["flock", "-n", "-F", "/tmp/daemon.lock", "/usr/bin/node", "/app/daemon.ts"]);
});
