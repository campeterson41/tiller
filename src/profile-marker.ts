// A short-lived loopback page identifies the new task window to the compositor.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";

const key = randomUUID();
const title = "Tiller " + key;
const state = (topic: string) => JSON.parse(execFileSync("hyprctl",["-j",topic],{encoding:"utf8",timeout:2000}));
const previous = new Set(state("clients").map((w: any) => w.address));
const laptop = () => {
  const monitor = state("monitors").find((m: any) => /^(eDP|LVDS|DSI)-/i.test(m.name));
  if (!monitor) throw Error("No built-in display available.");
  return monitor;
};
const display = laptop();
let marker = "";
let placing: Promise<boolean> | undefined;
async function place() {
  for (let i=0;i<30;i++) {
    const windows = state("clients").filter((w: any) => w.class === "chromium" &&
      w.title === title + " - Chromium" && !previous.has(w.address));
    if (windows.length === 1) {
      const window = windows[0];
      const monitor = laptop();
      const workspace = state("workspaces").find((w: any) => w.monitor === monitor.name &&
        w.id > 0 && w.id !== monitor.activeWorkspace.id)?.id ?? monitor.activeWorkspace.id;
      if (!/^0x[0-9a-f]+$/i.test(window.address) || !Number.isInteger(workspace)) return false;
      if (window.workspace.id !== workspace) {
        const move = `hl.dsp.window.move({workspace="${workspace}",follow=false,window="address:${window.address}"})`;
        execFileSync("hyprctl",["dispatch",move],{timeout:2000});
      }
      await wait(100);
      return state("clients").some((w: any) => w.address === window.address && w.title === window.title &&
        w.monitor === monitor.id && w.workspace.id === workspace);
    }
    await wait(100);
  }
  return false;
}
const server = createServer(async (request,response) => {
  response.setHeader("Cache-Control","no-store");
  response.setHeader("Referrer-Policy","no-referrer");
  if (request.method === "GET" && request.url === "/" + key) {
    response.setHeader("Content-Type","text/html; charset=utf-8");
    response.end(`<!doctype html><title>${title}</title><h1>Placing task window</h1>
      <script>fetch("/${key}/place").then(r => document.querySelector("h1").textContent =
        r.ok ? "Tiller workspace ready" : "Could not verify task display")</script>`);
  } else if (request.method === "GET" && request.url === "/" + key + "/place") {
    placing ??= place().catch(() => false);
    const ready = await placing;
    response.writeHead(ready ? 200 : 409).end();
    process.send?.(ready ? {monitor:display.name,marker,title} : {error:"Could not place the unique task window on the laptop display"});
    server.close();
  } else response.writeHead(404).end();
});
server.listen(0,"127.0.0.1",() => {
  const addr=server.address();
  if (!addr || typeof addr === "string") throw Error("Unable to start task marker");
  marker = `http://127.0.0.1:${addr.port}/${key}`;
  const browser = spawn(join(homedir(),".local/bin/chromium"),["--new-window",
    `--window-position=${display.x+24},${display.y+32}`,marker],{detached:true,stdio:"ignore"});
  browser.on("error",() => { process.send?.({error:"Could not launch the regular Chromium wrapper"}); server.close(); });
  browser.unref();
});
setTimeout(() => process.exit(0),20000).unref();
