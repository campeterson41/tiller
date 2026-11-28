import {createConnection} from "node:net";
import {spawn} from "node:child_process";
import {closeSync,existsSync,openSync} from "node:fs";
import {setTimeout as wait} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {join} from "node:path";
import {resolvePaths,ensureDirs} from "./paths.ts";

const paths = resolvePaths();

/**
 * Run the daemon in its own systemd user scope when one is available. Agent
 * harnesses often run each session in a cgroup that is killed when the session
 * ends; a daemon started inside it would take the shared browser down with it.
 * Set TILLER_NO_SCOPE=1 to keep the daemon in the caller's cgroup.
 */
export function daemonLaunch(argv: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const runtime = env.XDG_RUNTIME_DIR;
  const busAvailable = Boolean(env.DBUS_SESSION_BUS_ADDRESS) || Boolean(runtime && existsSync(join(runtime,"bus")));
  if (env.TILLER_NO_SCOPE === "1" || !busAvailable || !onPath("systemd-run",env)) return argv;
  return ["systemd-run","--user","--scope","--quiet","--collect","--slice=app.slice",
    `--unit=tiller-daemon-${process.pid}-${Date.now()}`,"--description=Tiller browser daemon","--",...argv];
}

export function daemonArgv(
  daemonPath: string,
  lockPath: string,
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  exists: (path: string) => boolean = existsSync,
): string[] {
  if (onPath("flock", env, exists)) return ["flock", "-n", "-F", lockPath, execPath, daemonPath];
  return [execPath, daemonPath, "--self-lock", lockPath];
}

function onPath(name: string, env: NodeJS.ProcessEnv, exists: (path: string) => boolean = existsSync): boolean {
  return (env.PATH ?? "").split(":").some(dir => dir && exists(join(dir,name)));
}

function connect() {
  return new Promise<import("node:net").Socket>((resolve,reject) => {
    const socket = createConnection(paths.socket);
    socket.once("error",reject);
    socket.once("connect", () => resolve(socket));
  });
}
export async function browserCommand(args: string[]) {
  let socket: import("node:net").Socket | undefined;
  try { socket = await connect(); } catch (error) {
    if (!["ENOENT","ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    if (args[0] === "stop") return {stopped:true};
    ensureDirs(paths);
    const log = openSync(paths.daemonLog,"a",0o600);
    const daemon = fileURLToPath(new URL("./daemon.ts",import.meta.url));
    const argv = daemonArgv(daemon, join(paths.run,"daemon.lock"));
    const launch = daemonLaunch(argv);
    let scopeFailed = false;
    const start = (cmd: string[]) => {
      const child = spawn(cmd[0], cmd.slice(1), {detached:true,stdio:["ignore",log,log]});
      child.unref();
      return child;
    };
    const first = start(launch);
    // If systemd-run itself fails (no user manager), fall back to a plain child.
    if (launch !== argv) first.once("exit", code => { if (code && !socket) scopeFailed = true; });
    let fellBack = false;
    for (let i=0;i<150;i++) {
      await wait(50);
      if (scopeFailed && !fellBack) { fellBack = true; start(argv); }
      try { socket = await connect(); break; } catch (error) {
        if (!["ENOENT","ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    closeSync(log);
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
