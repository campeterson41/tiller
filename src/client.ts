import {createConnection} from "node:net";
import {spawn} from "node:child_process";
import {closeSync,openSync} from "node:fs";
import {setTimeout as wait} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {join} from "node:path";
import {resolvePaths,ensureDirs} from "./paths.ts";

const paths = resolvePaths();
function connect() {
  return new Promise<import("node:net").Socket>((resolve,reject) => {
    const socket = createConnection(paths.socket);
    socket.once("error",reject);
    socket.once("connect", () => resolve(socket));
  });
}
export async function browserCommand(args: string[]) {
  let socket;
  try { socket = await connect(); } catch (error) {
    if (!["ENOENT","ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    if (args[0] === "stop") return {stopped:true};
    ensureDirs(paths);
    const log = openSync(paths.daemonLog,"a",0o600);
    const daemon = fileURLToPath(new URL("./daemon.ts",import.meta.url));
    const child = spawn("flock", ["-n","-F",join(paths.run,"daemon.lock"),process.execPath,daemon],
      {detached:true,stdio:["ignore",log,log]});
    closeSync(log);
    child.unref();
    for (let i=0;i<150;i++) {
      await wait(50);
      try { socket = await connect(); break; } catch (error) {
        if (!["ENOENT","ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    if (!socket) throw Error("Daemon did not start. Check " + paths.daemonLog);
  }
  socket.setEncoding("utf8");
  socket.end(JSON.stringify(args));
  let response = "";
  for await (const chunk of socket) response += chunk;
  if (!response) throw Error("Lost daemon response. Inspect the tab before retrying.");
  const reply = JSON.parse(response);
  if (reply.error) throw Error(reply.error);
  return reply.result;
}
