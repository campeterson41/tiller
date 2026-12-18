import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AddressInfo } from "node:net";

test("separate CLI clients share a tab, act by ref, see changes, and hold consequential clicks", async () => {
  const root = await mkdtemp(join(tmpdir(),"tiller-cli-"));
  const server = createServer((_req,res) => {
    res.setHeader("Content-Type","text/html");
    res.end('<title>Fixture</title><label>Filter<input></label><button onclick="document.querySelector(\'output\').textContent=\'Filtered\'">Apply</button><output>Ready</output><button onclick="document.title=\'Sent\'">Send</button><button onclick="document.title=\'Deleted\'">Delete</button><button onclick="document.title=\'Paid\'">Pay now</button>');
  });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const cli = async (...args:string[]) => JSON.parse((await promisify(execFile)("./bin/tiller",args,{
    env:{...process.env,TILLER_HOME:root,TILLER_HEADLESS:"1"},timeout:20000
  })).stdout);
  try {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const [page,other] = await Promise.all([cli("open",url),cli("open",url)]);
    assert.notEqual(page.tab,other.tab);
    const find = (label:string) => {
      const line = String(page.outline).split("\n").find(s => s.includes(label) && /\be\d+\b/.test(s));
      assert.ok(line,label + " missing in " + page.outline);
      return line.match(/\be\d+\b/)![0];
    };
    const typed = await cli("fill",page.tab,find("Filter"),"needle");
    assert.match(JSON.stringify(typed),/needle/);
    const initial = await cli("screenshot",page.tab);
    const original = await readFile(initial.path);
    assert.equal(original.subarray(1,4).toString(),"PNG");
    assert.equal(original.readUInt32BE(16),initial.width);
    assert.ok(initial.height > 0);
    const click = await cli("click",page.tab,find("Apply"));
    assert.match(JSON.stringify(click),/Filtered/);
    const updated = await cli("screenshot",page.tab);
    assert.notDeepEqual(await readFile(updated.path),original);
    const sent = await cli("click",page.tab,find("Send"));
    assert.equal(sent.title,"Sent");
    await assert.rejects(cli("click",page.tab,find("Delete")),/Held for human review \(delete\).*--confirm-delete/);
    assert.equal((await cli("read",page.tab)).title,"Sent");
    await assert.rejects(cli("click",page.tab,find("Pay now"),"--confirm-delete"),/Held for human review \(pay\)/);
    assert.equal((await cli("read",page.tab)).title,"Sent");
    const deleted = await cli("click",page.tab,find("Delete"),"--confirm-delete");
    assert.equal(deleted.title,"Deleted");
    const hist = await cli("history");
    assert.doesNotMatch(JSON.stringify(hist),/needle/);
    assert.ok(hist.some((e: any) => e.action === "click" && e.outcome === "dispatched (confirmed delete)"));
    await cli("close",page.tab);
    await assert.rejects(cli("read",page.tab),/Unknown tab/);
  } finally {
    try { await cli("stop"); } finally { server.close(); await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}); }
  }
});

test("supports trusted pointer clicks, batch actions, select, press, navigation, dialogs, console, net, eval, and full screenshots", async () => {
  const root = await mkdtemp(join(tmpdir(),"tiller-rich-"));
  const server = createServer((req,res) => {
    if (req.url === "/fail") { res.writeHead(500); res.end("boom"); return; }
    if (req.url === "/page2") {
      res.setHeader("Content-Type","text/html");
      res.end("<title>Page Two</title><h1>Second Page</h1>");
      return;
    }
    res.setHeader("Content-Type","text/html");
    res.end(`<!doctype html><title>Rich</title><body style="height:2200px">
      <label>Qty<input type="number" id="qty"></label>
      <div role="textbox" aria-label="Notes" contenteditable="true" id="notes"></div>
      <label>Plan<select id="plan"><option value="free">Free</option><option value="pro">Pro Plan</option></select></label>
      <button id="ptr" onpointerdown="document.getElementById('status').textContent='trusted:' + event.isTrusted + ':' + document.getElementById('qty').value + ':' + document.getElementById('notes').textContent + ':' + document.getElementById('plan').value">Submit</button>
      <input id="search" aria-label="Search" onkeydown="if(event.key==='Enter') document.getElementById('keyout').textContent='entered:' + this.value">
      <button id="ask" onclick="document.getElementById('dlg').textContent = confirm('Continue?') ? 'yes' : 'no'">Ask</button>
      <output id="status">idle</output><output id="keyout">none</output><output id="dlg">pending</output>
      <form><input aria-label="Msg"><button type="submit">Send</button></form>
      <form onsubmit="event.preventDefault(); document.getElementById('status').textContent='deleted-form'"><input aria-label="Danger"><button type="submit">Delete</button></form>
      <script>console.error('sample-err'); fetch('/fail');</script>
    </body>`);
  });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const cli = async (...args:string[]) => JSON.parse((await promisify(execFile)("./bin/tiller",args,{
    env:{...process.env,TILLER_HOME:root,TILLER_HEADLESS:"1"},timeout:20000
  })).stdout);
  try {
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const page = await cli("open", base);
    const find = (label:string) => {
      const line = String(page.outline).split("\n").find(s => s.includes(label) && /\be\d+\b/.test(s));
      assert.ok(line, label + " missing in " + page.outline);
      return line.match(/\be\d+\b/)![0];
    };

    const batched = await cli("batch", page.tab, JSON.stringify([
      { action: "fill", ref: find("Qty"), value: "42" },
      { action: "fill", ref: find("Notes"), value: "hello rich" },
      { action: "select", ref: find("Plan"), value: "Pro Plan" },
      { action: "click", ref: find("Submit") },
    ]));
    assert.equal(batched.steps, 4);
    assert.match(JSON.stringify(batched), /trusted:true:42:hello rich:pro/);

    await cli("fill", page.tab, find("Search"), "tiller");
    const pressed = await cli("press", page.tab, "Enter", find("Search"));
    assert.match(JSON.stringify(pressed), /entered:tiller/);

    await assert.rejects(cli("press", page.tab, "Enter", find("Danger")), /Held for human review \(delete\)/);
    const confirmedPress = await cli("press", page.tab, "Enter", find("Danger"), "--confirm-delete");
    assert.match(JSON.stringify(confirmedPress), /deleted-form/);

    const confirmedBatch = await cli("batch", page.tab, JSON.stringify([
      { action: "click", ref: find("Delete"), confirmDelete: true },
    ]));
    assert.equal(confirmedBatch.steps, 1);

    const evalRes = await cli("eval", page.tab, "({ title: document.title, h: document.body.scrollHeight })");
    assert.equal(evalRes.value.title, "Rich");
    assert.ok(evalRes.value.h >= 2200);

    const viewShot = await cli("screenshot", page.tab);
    const fullShot = await cli("screenshot", page.tab, "--full");
    assert.equal(fullShot.fullPage, true);
    assert.ok(fullShot.height > viewShot.height);

    const errs = await cli("console", page.tab, "--errors");
    assert.ok(errs.entries.some((e: any) => e.text.includes("sample-err")));
    const failed = await cli("net", page.tab, "--failed");
    assert.ok(failed.entries.some((e: any) => e.url.endsWith("/fail") && e.status === 500));

    const asked = await cli("click", page.tab, find("Ask"));
    assert.equal(asked.settled.state, "dialog");
    assert.equal(asked.dialog.message, "Continue?");
    const answered = await cli("dialog", page.tab, "accept");
    assert.match(JSON.stringify(answered), /yes/);

    const moved = await cli("goto", page.tab, base + "/page2");
    assert.equal(moved.title, "Page Two");
    const back = await cli("back", page.tab);
    assert.equal(back.title, "Rich");
    const fwd = await cli("forward", page.tab);
    assert.equal(fwd.title, "Page Two");
    const rel = await cli("reload", page.tab);
    assert.equal(rel.title, "Page Two");

    // Empty history file must not throw SyntaxError.
    await writeFile(join(root, "state/log/actions.jsonl"), "", { mode: 0o600 });
    assert.deepEqual(await cli("history"), []);
  } finally {
    try { await cli("stop"); } finally { server.close(); await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}); }
  }
});
