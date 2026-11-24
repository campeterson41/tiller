import assert from "node:assert/strict";
import test from "node:test";
import {CommandQueue} from "../src/command-queue.ts";

test("different tabs proceed independently while same-tab work and browser barriers stay ordered",async () => {
  const queue = new CommandQueue();
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  const slow = queue.run(["click","a"],async () => {
    events.push("begin");
    await gate.promise;
    throw Error("held");
  });
  const rejected = assert.rejects(slow,/held/);
  const record = (name:string) => async () => { events.push(name); };
  const same = queue.run(["read","a"],record("same"));
  await queue.run(["click","b"],record("other"));
  const screenshot = queue.run(["screenshot","b"],record("shot"));
  const later = queue.run(["fill","b"],record("after"));
  assert.deepEqual(events,["begin","other"]);
  gate.resolve();
  await Promise.all([rejected,same,screenshot,later]);
  assert.deepEqual(events,["begin","other","same","shot","after"]);
});

test("open commands run concurrently and close stays scoped to its tab", async () => {
  const queue = new CommandQueue();
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  const firstOpen = queue.run(["open","https://a.test"], async () => {
    events.push("open1-start");
    await gate.promise;
    events.push("open1-end");
  });
  await queue.run(["open","https://b.test"], async () => { events.push("open2"); });
  await queue.run(["close","tab-b"], async () => { events.push("close-b"); });
  assert.deepEqual(events,["open1-start","open2","close-b"]);
  gate.resolve();
  await firstOpen;
  assert.deepEqual(events,["open1-start","open2","close-b","open1-end"]);
});
