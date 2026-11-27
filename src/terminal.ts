import { fork, spawnSync } from "node:child_process";
import { constants } from "node:os";

export function terminal(verb: string, args: string[]) {
  if (args[0] === "--") args = args.slice(1);
  if (!args.length) throw Error("Missing command or destination");
  let program: string;
  if (verb === "exec") program = args.shift()!;
  else if (verb === "ssh") {
    program = "ssh";
    args = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", ...args];
  } else {
    program = "curl";
    args = ["--silent", "--show-error", "--fail-with-body", ...args];
  }
  const child = spawnSync(program, args, {stdio:"inherit",shell:false});
  if (child.error) throw child.error;
  return child.status ?? 128 + (constants.signals[child.signal!] || 1);
}

export function profileBounds(): Promise<unknown> {
  const child = fork(new URL("./profile-marker.ts",import.meta.url), [], {detached:true,stdio:["ignore","ignore","ignore","ipc"]});
  return new Promise((resolve,reject) => {
    child.once("error",reject);
    child.once("exit", () => reject(new Error("Task-window marker could not locate the built-in display or start its local page")));
    child.once("message", info => {
      child.disconnect();
      child.unref();
      if (info && typeof info === "object" && "error" in info) reject(new Error(String(info.error)));
      else resolve(info);
    });
  });
}
