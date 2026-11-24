// Preserve arrival order per tab. Commands that inspect or change shared
// browser state wait for earlier tabs and form a barrier for later ones.
const TAB_VERBS = new Set([
  "read", "fill", "click", "press", "select", "scroll",
  "goto", "back", "forward", "reload", "batch",
  "dialog", "console", "net", "eval", "close",
]);

export class CommandQueue {
  private barrier: Promise<void> = Promise.resolve();
  private tails = new Map<string, Promise<void>>();
  private nextOpen = 0;

  run(args: string[], operation: () => Promise<void>): Promise<void> {
    const [verb, tab] = args;
    const key = verb === "open" ? `open:${++this.nextOpen}` :
      TAB_VERBS.has(verb) && tab ? tab : undefined;
    if (!key) {
      const done = Promise.all([this.barrier, ...this.tails.values()]).then(operation);
      this.barrier = done.catch(() => {});
      this.tails.clear();
      return done;
    }
    const done = (this.tails.get(key) ?? this.barrier).then(operation);
    const tail = done.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return done;
  }
}
