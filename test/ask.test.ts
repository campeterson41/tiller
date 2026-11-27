import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASK_BINDING,
  ASK_HOST_TAG,
  MAX_WAIT_SECONDS,
  capWaitSeconds,
  parseAskStatusArgs,
  parseBindingPayload,
  parseShowArgs,
  sendDesktopNotification,
} from "../src/ask.ts";
import { Browser } from "../src/browser.ts";
import { command } from "../src/commands.ts";
import { diffSnapshots } from "../src/diff.ts";
import { CONTEXT_FUNCTION } from "../src/guard.ts";
import { ensureDirs, resolvePaths } from "../src/paths.ts";
import { renderTree } from "../src/snapshot.ts";
import type { Tab } from "../src/tab.ts";

async function clickBannerButton(tab: Tab, which: "done" | "cant" | "collapse" | "expand"): Promise<void> {
  const rectReply = await tab.evalInTillerWorld(`globalThis.__tillerBanner?.buttonRect(${JSON.stringify(which)}) ?? null`);
  const rect = rectReply?.result?.value;
  assert.ok(rect && rect.width > 0 && rect.height > 0, `Banner control "${which}" should have a clickable rect`);
  await tab.session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await tab.session.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await tab.session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
}

test("parseShowArgs, parseAskStatusArgs, capWaitSeconds, parseBindingPayload, and desktop notifications", () => {
  assert.deepEqual(parseShowArgs(["show"]), {
    tab: undefined,
    message: undefined,
    waitSeconds: undefined,
    requestedWaitSeconds: undefined,
  });
  assert.deepEqual(parseShowArgs(["show", "t1", "--message", "Please sign in here", "--wait", "300"]), {
    tab: "t1",
    message: "Please sign in here",
    waitSeconds: MAX_WAIT_SECONDS,
    requestedWaitSeconds: 300,
  });
  assert.deepEqual(parseShowArgs(["show", "--message=Verify human", "--wait=45", "t2"]), {
    tab: "t2",
    message: "Verify human",
    waitSeconds: 45,
    requestedWaitSeconds: 45,
  });
  assert.throws(() => parseShowArgs(["show", "--message", "No tab"]), /tab ID is required/);
  assert.throws(() => parseShowArgs(["show", "t1", "--message", "   "]), /cannot be empty/);
  assert.throws(() => parseShowArgs(["show", "t1", "--wait", "-5"]), /non-negative/);
  assert.throws(() => parseShowArgs(["show", "t1", "--unknown"]), /Unknown show option/);

  assert.deepEqual(parseAskStatusArgs(["ask-status", "t1"]), {
    tab: "t1",
    waitSeconds: undefined,
    requestedWaitSeconds: undefined,
    clear: false,
  });
  assert.deepEqual(parseAskStatusArgs(["ask-status", "t1", "--wait", "240", "--clear"]), {
    tab: "t1",
    waitSeconds: MAX_WAIT_SECONDS,
    requestedWaitSeconds: 240,
    clear: true,
  });
  assert.throws(() => parseAskStatusArgs(["ask-status"]), /Missing tab ID/);
  assert.equal(capWaitSeconds(999), MAX_WAIT_SECONDS);
  assert.equal(capWaitSeconds(0), 0);

  assert.deepEqual(parseBindingPayload(JSON.stringify({ id: "req-1", response: "done", reply: "  all set \n" }), "req-1"), {
    response: "done",
    reply: "all set",
  });
  assert.deepEqual(parseBindingPayload(JSON.stringify({ id: "req-1", response: "cant", reply: "" }), "req-1"), {
    response: "cant",
  });
  assert.equal(parseBindingPayload(JSON.stringify({ id: "wrong", response: "done" }), "req-1"), null);
  assert.equal(parseBindingPayload(JSON.stringify({ id: "req-1", response: "other" }), "req-1"), null);
  assert.equal(parseBindingPayload("not-json", "req-1"), null);

  let called: { cmd: string; args: string[] } | undefined;
  const sent = sendDesktopNotification("-sign in now", {
    icon: "/tmp/icon.png",
    runner: (cmd, args) => {
      called = { cmd, args };
      return true;
    },
  });
  assert.equal(sent, true);
  assert.ok(called);
  assert.deepEqual(called!.args, ["-a", "Tiller", "-i", "/tmp/icon.png", "--", "Tiller", "-sign in now"]);
  assert.equal(sendDesktopNotification("missing", { runner: () => false }), false);
});

test("banner injects safely, stays out of outlines/diffs/guard, survives redirects, handles done/cant/timeout/closed, and cleans up", async () => {
  const root = await mkdtemp(join(tmpdir(), "tiller-ask-"));
  const server = createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: "/step2" });
      res.end();
      return;
    }
    if (req.url === "/step2") {
      res.setHeader("Content-Type", "text/html");
      res.end("<!doctype html><title>Step Two</title><h1>2FA Check</h1><button>Continue</button>");
      return;
    }
    if (req.url === "/step3") {
      res.setHeader("Content-Type", "text/html");
      res.end("<!doctype html><title>Step Three</title><h1>Dashboard</h1>");
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
      <title>Sign In</title>
      <style>
        * { font-family: serif !important; }
        body { background: #101418; color: #f8fafc; }
      </style>
      <h1>Sign in to Demo</h1>
      <label>Email<input id="email" type="email"></label>
      <button id="login">Sign in</button>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const paths = resolvePaths({ ...process.env, TILLER_HOME: root });
  ensureDirs(paths);
  const browser = new Browser(paths);

  try {
    await browser.start({ headed: false });
    const opened = await command(browser, ["open", base]);
    const tab = browser.tabs.get(opened.tab)!;
    assert.ok(tab, "expected opened tab");
    const snapBefore = await tab.snapshot();

    // 1. Inject banner with HTML characters to verify textContent-only rendering and closed shadow root.
    const promptMsg = `<img src=x onerror="window.__xss=1">Please sign in here`;
    const ask1 = await tab.startAsk(promptMsg);
    assert.equal(ask1.status, "pending");

    const pageCheck = await tab.session.send("Runtime.evaluate", {
      expression: `(() => {
        const host = document.querySelector(${JSON.stringify(ASK_HOST_TAG)});
        return {
          hasHost: !!host,
          shadowRootVisibleToPage: host ? host.shadowRoot !== null : null,
          pageSeesBinding: typeof window[${JSON.stringify(ASK_BINDING)}] !== "undefined",
          pageSeesBannerHandle: typeof window.__tillerBanner !== "undefined",
          xssRan: Boolean(window.__xss),
          guardContext: host ? (${CONTEXT_FUNCTION}).call(host) : "missing",
        };
      })()`,
      returnByValue: true,
    });
    assert.deepEqual(pageCheck.result.value, {
      hasHost: true,
      shadowRootVisibleToPage: false,
      pageSeesBinding: false,
      pageSeesBannerHandle: false,
      xssRan: false,
      guardContext: null,
    });

    // 2. Excluded from Tiller's own snapshots, outlines, refs, and diffs.
    const snapWithBanner = await tab.snapshot();
    const outline = renderTree(snapWithBanner.roots).text;
    assert.match(outline, /Sign in to Demo/);
    assert.doesNotMatch(outline, /Please sign in here/);
    assert.doesNotMatch(outline, /I can't do this/);
    assert.doesNotMatch(outline, /\bDone\b/);
    assert.doesNotMatch(outline, /Optional note/);
    assert.doesNotMatch(outline, /\bTiller\b/);
    for (const entry of tab.refs.byRef.values()) {
      assert.doesNotMatch(entry.name, /Done|I can't do this|Collapse|Optional note|Tiller/);
    }
    const diff = diffSnapshots(snapBefore, snapWithBanner);
    assert.equal(diff.lines.length, 0, `Banner leaked into snapshot diff: ${diff.lines.join("; ")}`);

    // Wrong request id sent to binding in isolated world must be ignored.
    await tab.evalInTillerWorld(`${ASK_BINDING}(JSON.stringify({ id: "wrong-id", response: "done" }))`);
    assert.equal(tab.ask?.status, "pending");

    // 3. Survives navigation + HTTP 302 redirect and remains excluded from outline.
    await command(browser, ["goto", tab.id, `${base}/redirect`]);
    assert.equal(tab.url, `${base}/step2`);
    const postNavHost = await tab.evalInTillerWorld("Boolean(globalThis.__tillerBanner?.host?.isConnected)");
    assert.equal(postNavHost.result.value, true, "banner should survive navigation and redirect");
    const postNavOutline = (await command(browser, ["read", tab.id])).outline as string;
    assert.match(postNavOutline, /2FA Check/);
    assert.doesNotMatch(postNavOutline, /Please sign in here|I can't do this|\bDone\b/);

    // 4. Collapse and expand controls work via real pointer clicks.
    await clickBannerButton(tab, "collapse");
    const expandRect = (await tab.evalInTillerWorld(`globalThis.__tillerBanner?.buttonRect("expand")`)).result.value;
    assert.ok(expandRect.width > 0 && expandRect.height > 0, "expand button should be visible when collapsed");
    await clickBannerButton(tab, "expand");
    const doneRect = (await tab.evalInTillerWorld(`globalThis.__tillerBanner?.buttonRect("done")`)).result.value;
    assert.ok(doneRect.width > 0 && doneRect.height > 0, "done button should be visible after expand");

    // 5. Clicking Done with optional reply resolves waiter, removes banner, and cleans up new-document script.
    await tab.evalInTillerWorld(`globalThis.__tillerBanner?.setReply("Signed in with 2FA")`);
    const waitDone = tab.waitForAsk(ask1.id, 5000);
    await clickBannerButton(tab, "done");
    const doneResult = await waitDone;
    assert.deepEqual(doneResult, {
      response: "done",
      reply: "Signed in with 2FA",
      url: `${base}/step2`,
      title: "Step Two",
    });

    const afterDoneStatus = await command(browser, ["ask-status", tab.id]);
    assert.equal(afterDoneStatus.status, "done");
    assert.equal(afterDoneStatus.response, "done");
    assert.equal(afterDoneStatus.reply, "Signed in with 2FA");

    const removedNow = await tab.session.send("Runtime.evaluate", {
      expression: `document.querySelector(${JSON.stringify(ASK_HOST_TAG)}) === null`,
      returnByValue: true,
    });
    assert.equal(removedNow.result.value, true, "banner host should be removed after Done");

    // Navigate again and confirm banner does NOT come back.
    await command(browser, ["goto", tab.id, `${base}/step3`]);
    const stillGone = await tab.session.send("Runtime.evaluate", {
      expression: `document.querySelector(${JSON.stringify(ASK_HOST_TAG)}) === null`,
      returnByValue: true,
    });
    assert.equal(stillGone.result.value, true, "banner should not reappear after cleanup");

    // 6. "I can't do this" returns response: "cant" and cleans up.
    const ask2 = await tab.startAsk("Can you approve this payment?");
    const waitCant = tab.waitForAsk(ask2.id, 5000);
    await clickBannerButton(tab, "cant");
    const cantResult = await waitCant;
    assert.equal(cantResult.response, "cant");
    assert.equal(cantResult.url, `${base}/step3`);
    assert.equal(cantResult.title, "Step Three");

    // 7. Timeout keeps the banner mounted so agents can loop waits.
    const ask3 = await tab.startAsk("Click Verify Human when ready.");
    const timedOut = await tab.waitForAsk(ask3.id, 120);
    assert.equal(timedOut.response, "timeout");
    assert.equal(tab.ask?.status, "pending");
    const stillMounted = await tab.evalInTillerWorld("Boolean(globalThis.__tillerBanner?.host?.isConnected)");
    assert.equal(stillMounted.result.value, true, "banner should stay mounted after timeout");

    // ask-status --clear removes banner cleanly.
    const cleared = await command(browser, ["ask-status", tab.id, "--clear"]);
    assert.equal(cleared.status, "cleared");
    const clearedCheck = await tab.session.send("Runtime.evaluate", {
      expression: `document.querySelector(${JSON.stringify(ASK_HOST_TAG)}) === null`,
      returnByValue: true,
    });
    assert.equal(clearedCheck.result.value, true);

    // 8. Closing a tab while waiting resolves with "closed" and ask-status reports "closed".
    const opened2 = await command(browser, ["open", base]);
    const tab2 = browser.tabs.get(opened2.tab)!;
    const ask4 = await tab2.startAsk("Please verify this account.");
    const waitClosed = tab2.waitForAsk(ask4.id, 5000);
    await browser.closeTab(tab2);
    const closedResult = await waitClosed;
    assert.equal(closedResult.response, "closed");
    const closedStatus = await command(browser, ["ask-status", tab2.id]);
    assert.equal(closedStatus.status, "closed");
    assert.equal(closedStatus.response, "closed");
  } finally {
    await browser.stop();
    server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
