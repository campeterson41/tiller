import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AddressInfo } from "node:net";
import { gpuEnabled } from "../src/launch.ts";

test("GPU is on unless TILLER_GPU turns it off", () => {
  assert.equal(gpuEnabled({}), true);
  assert.equal(gpuEnabled({ TILLER_GPU: "1" }), true);
  for (const off of ["0", "false", "OFF", " no "]) assert.equal(gpuEnabled({ TILLER_GPU: off }), false, off);
});

test("pages do not see navigator.webdriver", async () => {
  const root = await mkdtemp(join(tmpdir(), "tiller-launch-"));
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<title>Fixture</title><p>Hello</p>");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)("./bin/tiller", args, {
    env: { ...process.env, TILLER_HOME: root, TILLER_HEADLESS: "1" }, timeout: 20000,
  })).stdout);
  try {
    const page = await cli("open", "http://127.0.0.1:" + (server.address() as AddressInfo).port);
    const result = await cli("eval", page.tab, "navigator.webdriver");
    assert.equal(result.value, false);
  } finally {
    await cli("stop").catch(() => {});
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
