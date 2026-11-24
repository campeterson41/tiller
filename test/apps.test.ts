import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("installed command chains connector results, preserves approvals and keeps the journal private", async () => {
  const root = await mkdtemp(join(tmpdir(),"tiller-app-"));
  const recorder = join(root,"requests");
  const mock = `#!/usr/bin/env node
const lines = require("node:readline").createInterface({input:process.stdin});
const tools = Object.fromEntries(["gmail.get_profile","gmail.create_draft","google_calendar.search_events"].map(k=>[k,{}]));
let approval;
function respond(id,result) { console.log(JSON.stringify({id,result})); }
lines.on("line",line=>{
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.id === "approval") {
    if (!m.error) process.exit(2);
    respond(approval,{isError:true,content:[{type:"text",text:"Approval required"}]}); return;
  }
  if (m.method === "initialize") return respond(m.id,{});
  if (m.method === "thread/start") return respond(m.id,{thread:{id:"test"}});
  if (m.method === "mcpServerStatus/list") return respond(m.id,{data:[{name:"codex_apps",tools}]});
  const p=m.params;
  require("node:fs").appendFileSync(process.env.RECORDER,p.tool+"\\n");
  if (p.tool === "gmail.create_draft") {
    approval=m.id; console.log(JSON.stringify({id:"approval",method:"mcpServer/elicitation/request",params:{}})); return;
  }
  if (p.tool === "gmail.get_profile") return respond(m.id,{structuredContent:{email:"private@example.test"}});
  if (p.arguments.calendar_id !== "private@example.test") return respond(m.id,{isError:true,content:[{type:"text",text:"Wrong calendar"}]});
  respond(m.id,{structuredContent:{events:[]}});
});`;
  await writeFile(join(root,"codex"),mock,{mode:0o700});
  async function cli(args: string[], input: unknown) {
    const child = spawn("./bin/tiller",args,{env:{...process.env,TILLER_HOME:root,
      RECORDER:recorder,PATH:root+":"+process.env.PATH},stdio:"pipe"});
    let out="", err="";
    child.stdout.on("data",chunk => out+=chunk);
    child.stderr.on("data",chunk => err+=chunk);
    const done = new Promise<number|null>(resolve => child.once("close",resolve));
    child.stdin.end(JSON.stringify(input));
    if (await done !== 0) throw Error(err);
    return JSON.parse(out);
  }
  try {
    const profile = {tool:"gmail.get_profile"};
    const draft = {tool:"gmail.create_draft",args:{}};
    const flow = await cli(["flow"],[profile,{tool:"google_calendar.search_events",args:{calendar_id:{$from:[0,"email"]}}}]);
    assert.deepEqual(flow.results[1],{events:[]});
    const expected = "gmail.get_profile\ngoogle_calendar.search_events\n";
    await assert.rejects(cli(["flow"],[profile,draft]),/requires --write/);
    await assert.rejects(cli(["app","gmail.send_email","--write"],{}),/Unsupported/);
    assert.equal(await readFile(recorder,"utf8"),expected);
    await assert.rejects(cli(["flow","--write"],[profile,draft,profile]),/Approval required.*1 earlier step/);
    assert.equal(await readFile(recorder,"utf8"),expected+"gmail.get_profile\ngmail.create_draft\n");
    const events = (await readFile(join(root,"state/log/actions.jsonl"),"utf8")).trim().split("\n").map(line=>JSON.parse(line));
    assert.equal(events.at(-1).outcome,"unconfirmed");
    assert.ok(!JSON.stringify(events).includes("private@example.test"));
  } finally { await rm(root,{recursive:true,force:true}); }
});
