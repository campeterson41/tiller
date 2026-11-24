// Chrome DevTools Protocol over the browser's debugging pipe.
//
// The pipe (fd 3 in, fd 4 out, NUL-delimited JSON) is used instead of a
// debugging port so that no other local process can attach to the browser.

import type { Readable, Writable } from "node:stream";

export type CdpParams = Record<string, unknown>;
type Listener = (params: any, sessionId: string | undefined) => void;

interface Pending {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  method: string;
}

export class CdpError extends Error {
  code: number | undefined;
  method: string;
  constructor(method: string, message: string, code?: number) {
    super(`${method}: ${message}`);
    this.method = method;
    this.code = code;
  }
}

export class Cdp {
  #out: Writable;
  #nextId = 1;
  #pending = new Map<number, Pending>();
  #listeners = new Map<string, Set<Listener>>();
  #sessionListeners = new Map<string, Map<string, Set<Listener>>>();
  #buffer: Buffer[] = [];
  #closed = false;
  onClose: (() => void) | undefined;

  constructor(input: Readable, output: Writable) {
    this.#out = output;
    input.on("data", (chunk: Buffer) => this.#onData(chunk));
    input.on("close", () => this.#onClosed());
    input.on("error", () => this.#onClosed());
    output.on("error", () => this.#onClosed());
  }

  get closed(): boolean {
    return this.#closed;
  }

  #onClosed(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      pending.reject(new CdpError(pending.method, "browser connection closed"));
    }
    this.#pending.clear();
    this.onClose?.();
  }

  #onData(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(0, start);
      if (end === -1) {
        if (start < chunk.length) this.#buffer.push(chunk.subarray(start));
        return;
      }
      const piece = chunk.subarray(start, end);
      const raw = this.#buffer.length
        ? Buffer.concat([...this.#buffer, piece]).toString("utf8")
        : piece.toString("utf8");
      this.#buffer = [];
      start = end + 1;
      if (raw) this.#dispatch(raw);
    }
  }

  #dispatch(raw: string): void {
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) {
        pending.reject(new CdpError(pending.method, message.error.message ?? "error", message.error.code));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message.method !== "string") return;
    const sessionId: string | undefined = message.sessionId;
    if (sessionId) {
      const scoped = this.#sessionListeners.get(sessionId)?.get(message.method);
      if (scoped) for (const listener of [...scoped]) this.#safe(listener, message.params, sessionId);
    }
    const global = this.#listeners.get(message.method);
    if (global) for (const listener of [...global]) this.#safe(listener, message.params, sessionId);
  }

  #safe(listener: Listener, params: any, sessionId: string | undefined): void {
    try {
      listener(params ?? {}, sessionId);
    } catch (error) {
      process.stderr.write(`tiller: listener error: ${(error as Error).stack ?? error}\n`);
    }
  }

  send<T = any>(method: string, params?: CdpParams, sessionId?: string): Promise<T> {
    if (this.#closed) return Promise.reject(new CdpError(method, "browser connection closed"));
    const id = this.#nextId++;
    const message: Record<string, unknown> = { id, method };
    if (params) message.params = params;
    if (sessionId) message.sessionId = sessionId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CdpError(method, "response timed out; inspect state before retrying"));
      }, 15000);
      this.#pending.set(id, {
        method,
        resolve(value) { clearTimeout(timer); resolve(value); },
        reject(error) { clearTimeout(timer); reject(error); },
      });
      this.#out.write(JSON.stringify(message) + "\0");
    });
  }

  /** Listen for an event on every session. Returns an unsubscribe function. */
  on(method: string, listener: Listener): () => void {
    let set = this.#listeners.get(method);
    if (!set) this.#listeners.set(method, (set = new Set()));
    set.add(listener);
    return () => set.delete(listener);
  }

  /** Listen for an event on one session only. */
  onSession(sessionId: string, method: string, listener: Listener): () => void {
    let byMethod = this.#sessionListeners.get(sessionId);
    if (!byMethod) this.#sessionListeners.set(sessionId, (byMethod = new Map()));
    let set = byMethod.get(method);
    if (!set) byMethod.set(method, (set = new Set()));
    set.add(listener);
    return () => set.delete(listener);
  }

  dropSession(sessionId: string): void {
    this.#sessionListeners.delete(sessionId);
  }

  session(sessionId: string): CdpSession {
    return new CdpSession(this, sessionId);
  }
}

/** A connection scoped to one attached target. */
export class CdpSession {
  cdp: Cdp;
  id: string;
  constructor(cdp: Cdp, id: string) {
    this.cdp = cdp;
    this.id = id;
  }
  send<T = any>(method: string, params?: CdpParams): Promise<T> {
    return this.cdp.send<T>(method, params, this.id);
  }
  on(method: string, listener: (params: any) => void): () => void {
    return this.cdp.onSession(this.id, method, listener);
  }
}
