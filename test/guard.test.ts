import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY, decide, loadPolicy } from "../src/guard.ts";

test("default policy allows sends on support and admin origins while holding direct messaging, payments, and deletes", () => {
  assert.equal(decide(DEFAULT_POLICY, "https://support.console.aws.amazon.com/support/home", "send"), "allow");
  assert.equal(decide(DEFAULT_POLICY, "https://console.cloud.google.com/auth/audience", "send"), "allow");
  assert.equal(decide(DEFAULT_POLICY, "https://dash.cloudflare.com/", "send"), "allow");
  assert.equal(decide(DEFAULT_POLICY, "http://127.0.0.1:8080/", "send"), "allow");

  for (const url of [
    "https://mail.google.com/mail/u/0/#inbox",
    "https://outlook.office.com/mail/",
    "https://app.slack.com/client/T123",
    "https://x.com/compose/post",
    "https://www.linkedin.com/messaging/",
    "https://app.asana.com/0/123",
  ]) {
    assert.equal(decide(DEFAULT_POLICY, url, "send"), "confirm", `expected send confirm on ${url}`);
  }

  assert.equal(decide(DEFAULT_POLICY, "https://support.console.aws.amazon.com/support/home", "pay"), "confirm");
  assert.equal(decide(DEFAULT_POLICY, "https://support.console.aws.amazon.com/support/home", "delete"), "confirm");
});

test("policy.json overrides classes and originClasses cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tiller-guard-"));
  try {
    const file = join(dir, "policy.json");
    await writeFile(
      file,
      JSON.stringify({
        classes: { send: "confirm" },
        originClasses: {
          "support.console.aws.amazon.com": { send: "allow" },
        },
      }),
    );
    const policy = loadPolicy(file);
    assert.equal(decide(policy, "https://support.console.aws.amazon.com/support/home", "send"), "allow");
    assert.equal(decide(policy, "https://example.com/contact", "send"), "confirm");
    assert.equal(decide(policy, "https://mail.google.com/", "send"), "confirm");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("confirmDelete allows confirmed deletes only and never overrides pay, held sends, or deny policies", () => {
  assert.equal(decide(DEFAULT_POLICY, "https://dash.cloudflare.com/", "delete"), "confirm");
  assert.equal(decide(DEFAULT_POLICY, "https://dash.cloudflare.com/", "delete", { confirmDelete: true }), "allow");

  // Never bypasses pay or held direct-messaging sends.
  assert.equal(decide(DEFAULT_POLICY, "https://dash.cloudflare.com/", "pay", { confirmDelete: true }), "confirm");
  assert.equal(decide(DEFAULT_POLICY, "https://mail.google.com/mail/u/0/#inbox", "send", { confirmDelete: true }), "confirm");

  // Never bypasses read-only origins or explicit deny rules.
  const strictPolicy = {
    classes: { ...DEFAULT_POLICY.classes, delete: "deny" as const },
    origins: { ...DEFAULT_POLICY.origins, "readonly.example": "read" as const },
    originClasses: { ...DEFAULT_POLICY.originClasses, "locked.example": { delete: "deny" as const } },
  };
  assert.equal(decide(strictPolicy, "https://dash.cloudflare.com/", "delete", { confirmDelete: true }), "deny");
  assert.equal(decide(strictPolicy, "https://readonly.example/items", "delete", { confirmDelete: true }), "deny");
  assert.equal(decide(strictPolicy, "https://locked.example/items", "delete", { confirmDelete: true }), "deny");
});
