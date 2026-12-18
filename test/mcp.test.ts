import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createServer } from "node:http";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";

test("MCP clients see a real browser tab and PNG through the shared daemon",async () => {
  const root = await mkdtemp(join(tmpdir(),"tiller-mcp-"));
  const env = {...process.env,TILLER_HOME:root,TILLER_HEADLESS:"1"} as Record<string,string>;
  const site=createServer((_req,res)=>res.end("<title>MCP fixture</title><h1>Hello Tiller</h1><label>Name<input></label><button onclick=\"document.querySelector('h1').textContent='Hi ' + document.querySelector('input').value\">Go</button><button onclick=\"document.querySelector('h1').textContent='Removed'\">Delete</button>"));
  await new Promise<void>(resolve=>site.listen(0,"127.0.0.1",resolve));
  const client=new Client({name:"tiller-verification",version:"1"});
  try {
    await client.connect(new StdioClientTransport({command:"./bin/tiller",args:["mcp"],env}));
    const tools=(await client.listTools()).tools;
    const toolNames=tools.map(tool=>tool.name);
    for (const expected of ["open","goto","read","click","fill","select","press","scroll","batch","dialog","console","net","eval","screenshot","show","hide","close","tabs","apps","app_flow"]) {
      assert.ok(toolNames.includes(expected), "missing MCP tool: " + expected);
    }
    const showTool=tools.find(tool=>tool.name==="show");
    assert.ok(showTool?.inputSchema?.properties?.message, "show tool missing message property");
    assert.ok(showTool?.inputSchema?.properties?.wait_seconds, "show tool missing wait_seconds property");
    const clickTool=tools.find(tool=>tool.name==="click");
    assert.ok(clickTool?.inputSchema?.properties?.confirmDelete, "click tool missing confirmDelete property");
    const pressTool=tools.find(tool=>tool.name==="press");
    assert.ok(pressTool?.inputSchema?.properties?.confirmDelete, "press tool missing confirmDelete property");
    const batchTool=tools.find(tool=>tool.name==="batch");
    assert.ok(batchTool?.inputSchema?.properties?.confirmDelete, "batch tool missing confirmDelete property");
    const opened=await client.callTool({name:"open",arguments:{url:`http://127.0.0.1:${(site.address() as AddressInfo).port}`}});
    const [{text}] = opened.content as Array<{text:string}>;
    const page=JSON.parse(text);
    assert.match(page.outline,/Hello Tiller/);
    const find = (label:string) => String(page.outline).split("\n").find(s => s.includes(label) && /\be\d+\b/.test(s))!.match(/\be\d+\b/)![0];
    const batchRes=await client.callTool({name:"batch",arguments:{tab:page.tab,steps:[
      {action:"fill",ref:find("Name"),value:"Alex"},
      {action:"click",ref:find("Go")},
    ]}});
    assert.match((batchRes.content as Array<{text:string}>)[0].text,/Hi Alex/);
    const heldDel=await client.callTool({name:"click",arguments:{tab:page.tab,ref:find("Delete")}});
    assert.equal(heldDel.isError, true);
    assert.match((heldDel.content as Array<{text:string}>)[0].text, /Held for human review \(delete\)/);
    const confirmedDel=await client.callTool({name:"click",arguments:{tab:page.tab,ref:find("Delete"),confirmDelete:true}});
    assert.ok(!confirmedDel.isError);
    assert.match((confirmedDel.content as Array<{text:string}>)[0].text, /Removed/);
    const shot=await client.callTool({name:"screenshot",arguments:{tab:page.tab,fullPage:true}});
    const [image,meta]=shot.content as Array<{mimeType?:string,data?:string,text?:string}>;
    assert.equal(image.mimeType,"image/png");
    assert.equal(Buffer.from(image.data!,"base64").subarray(1,4).toString(),"PNG");
    assert.equal(JSON.parse(meta.text!).fullPage,true);
    assert.ok(!(await client.callTool({name:"close",arguments:{tab:page.tab}})).isError);
  } finally {
    await client.close();
    site.close();
    try {execFileSync("./bin/tiller",["stop"],{env,timeout:20000});}
    finally {await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
  }
});
