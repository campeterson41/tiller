import { createServer } from "node:net";
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { resolvePaths, ensureDirs } from "./paths.ts";
import { PendingWait } from "./ask.ts";
import { Browser } from "./browser.ts";
import { CommandQueue } from "./command-queue.ts";
import { dispatchCommand } from "./commands.ts";
import { SPECIAL_WORKSPACE } from "./window.ts";

// The CLI owns the lifetime lock (via flock on Linux, or --self-lock where flock is absent).
process.umask(0o077);
const paths = resolvePaths();
ensureDirs(paths);

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function acquireSelfLock(lockPath: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return () => {
        try {
          const current = Number(readFileSync(lockPath, "utf8").trim());
          if (current === process.pid) unlinkSync(lockPath);
        } catch {}
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let existingPid = NaN;
      try { existingPid = Number(readFileSync(lockPath, "utf8").trim()); } catch {}
      if (isPidAlive(existingPid)) process.exit(0);
      try { unlinkSync(lockPath); } catch {}
    }
  }
  process.exit(0);
}

const selfLockIdx = process.argv.indexOf("--self-lock");
const releaseSelfLock = selfLockIdx >= 0 && process.argv[selfLockIdx + 1]
  ? acquireSelfLock(process.argv[selfLockIdx + 1])
  : () => {};
process.once("exit", releaseSelfLock);

const browser = new Browser(paths);
await browser.start();
browser.onExit = () => {
  process.stderr.write("tiller: browser exited; will relaunch on next command\n");
};
const queue = new CommandQueue();
const MAX_REQUEST_BYTES = 2_000_000;

const server = createServer({allowHalfOpen:true}, socket => {
  let data = "";
  let oversized = false;
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  socket.on("data", chunk => {
    if (oversized) return;
    data += chunk;
    if (data.length > MAX_REQUEST_BYTES) {
      oversized = true;
      socket.end(JSON.stringify({error:"Request exceeds 2 MB limit"}));
    }
  });
  socket.on("end", async () => {
    if (oversized) return;
    try {
      const args: unknown = JSON.parse(data);
      if (!Array.isArray(args) || !args.every(arg => typeof arg === "string")) throw Error("Expected command arguments");
      let deferred: PendingWait | undefined;
      let result: unknown;
      let handled = false;
      const runInPhase = async () => {
        if (args[0] === "stop") {
          handled = true;
          await new Promise<void>(resolve => socket.end(JSON.stringify({result:{stopped:true}}), () => resolve()));
          await shutdown();
          return;
        }
        if (args[0] === "hide" && !browser.isAlive()) {
          handled = true;
          socket.end(JSON.stringify({result:{visible:false,workspace:SPECIAL_WORKSPACE,running:false}}));
          return;
        }
        if (args[0] === "tabs" && !browser.isAlive()) {
          handled = true;
          socket.end(JSON.stringify({result:[]}));
          return;
        }
        if (args[0] === "ask-status" && !browser.isAlive()) {
          const out = await dispatchCommand(browser, args);
          if (out instanceof PendingWait) deferred = out;
          else result = out;
          return;
        }
        if (args[0] !== "history") {
          await browser.ensureStarted();
        }
        const out = await dispatchCommand(browser, args);
        if (out instanceof PendingWait) deferred = out;
        else result = out;
      };
      if (args[0] === "ask-status") {
        await runInPhase();
      } else {
        await queue.run(args, runInPhase);
      }
      if (handled) return;
      if (deferred) {
        const ac = new AbortController();
        const onClose = () => ac.abort();
        socket.once("close", onClose);
        try {
          result = await deferred.run(ac.signal);
        } finally {
          socket.off("close", onClose);
        }
      }
      if (!socket.writableEnded) socket.end(JSON.stringify({result}));
    } catch (error) {
      if (!socket.writableEnded) socket.end(JSON.stringify({error:String(error)}));
    }
  });
});
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  await browser.stop();
  try { unlinkSync(paths.socket); } catch {}
  releaseSelfLock();
  process.exit(0);
}
try { unlinkSync(paths.socket); } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
server.listen(paths.socket);
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
