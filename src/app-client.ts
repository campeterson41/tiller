// Local stdio client for the Codex app-server protocol. No model turn is started.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

interface Pending {
  finish(error: Error | null, result?: any): void;
}

export class AppClient {
  private child = spawn("codex", ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "ignore"] });
  private pending = new Map<number, Pending>();
  private nextId = 0;
  private closed = false;
  private threadId: string | null = null;
  private starting: Promise<string> | null = null;

  constructor() {
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", line => {
      let reply;
      try { reply = JSON.parse(line); } catch { return; }
      if (reply.method && reply.id !== undefined) {
        // A standalone CLI cannot satisfy an interactive provider challenge.
        this.child.stdin.write(JSON.stringify({ id: reply.id, error: {
          code: -32601, message: "Interactive approval requires the connected app."
        } }) + "\n");
      } else if (reply.id !== undefined) {
        const error = reply.error ? new Error(reply.error.message || "Provider request failed") : null;
        this.pending.get(reply.id)?.finish(error, reply.result);
      }
    });
    const failed = () => {
      this.closed = true;
      this.threadId = null;
      for (const waiter of this.pending.values()) waiter.finish(new Error("Local Codex app connection closed"));
    };
    this.child.once("exit", failed);
    this.child.once("error", failed);
    this.child.stdin.on("error", failed);
  }

  get alive(): boolean {
    return !this.closed && this.child.exitCode === null;
  }

  request(method: string, params: unknown): Promise<any> {
    if (this.closed) return Promise.reject(new Error("App connection unavailable"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(`${method} timed out. Check the app before retrying.`)), 60000);
      const finish = (error: Error | null, result?: unknown) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      this.pending.set(id, { finish });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  async start(): Promise<string> {
    if (this.threadId && this.alive) return this.threadId;
    if (!this.starting) {
      this.starting = (async () => {
        await this.request("initialize", {
          clientInfo: { name: "tiller", version: "0.3.0" }, capabilities: { experimentalApi: true }
        });
        this.child.stdin.write('{"method":"initialized"}\n');
        const { thread } = await this.request("thread/start", {
          ephemeral: true, cwd: fileURLToPath(new URL("../", import.meta.url)), sandbox: "read-only", approvalPolicy: "never"
        });
        this.threadId = thread.id as string;
        return this.threadId;
      })().finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  close() {
    this.closed = true;
    this.threadId = null;
    this.child.stdin.end();
    this.child.kill();
  }
}
