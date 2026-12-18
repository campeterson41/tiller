import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { browserCommand } from "./client.ts";
import { appCommand, closeSharedAppClient } from "./apps.ts";

export async function serve() {
  const server = new McpServer({ name: "tiller", version: "0.5.0" });
  const tab = z.string().describe("Tiller tab ID from open or tabs");
  const ref = z.string().describe("Element reference from the latest outline");
  const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

  server.registerTool("open", {
    description: "Open an HTTP(S) page in Tiller's browser (hidden by default) and return its outline.",
    inputSchema: { url: z.string().url() },
  }, async ({ url }) => text(await browserCommand(["open", url])));

  server.registerTool("goto", {
    description: "Navigate an existing tab to an HTTP(S) URL, or run back, forward, or reload.",
    inputSchema: {
      tab,
      url: z.string().url().optional(),
      action: z.enum(["back", "forward", "reload"]).optional(),
    },
  }, async ({ tab, url, action }) => {
    if (action) return text(await browserCommand([action, tab]));
    if (!url) throw Error("Provide either url or action");
    return text(await browserCommand(["goto", tab, url]));
  });

  server.registerTool("read", {
    description: "Read a tab's current outline.",
    inputSchema: { tab, all: z.boolean().optional() },
  }, async ({ tab, all }) => text(await browserCommand(all ? ["read", tab, "--all"] : ["read", tab])));

  server.registerTool("click", {
    description: "Click a named control by reference using trusted pointer input and return changes.",
    inputSchema: {
      tab,
      ref,
      confirmDelete: z.boolean().optional().describe("Allow a held delete/removal click only after the user has explicitly approved this specific deletion."),
    },
  }, async ({ tab, ref, confirmDelete }) =>
    text(await browserCommand(confirmDelete ? ["click", tab, ref, "--confirm-delete"] : ["click", tab, ref])));

  server.registerTool("fill", {
    description: "Fill an editable input, textarea, or contenteditable field and return changes.",
    inputSchema: { tab, ref, value: z.string() },
  }, async ({ tab, ref, value }) => text(await browserCommand(["fill", tab, ref, value])));

  server.registerTool("select", {
    description: "Select an option by value or visible label in a native select element.",
    inputSchema: { tab, ref, value: z.string() },
  }, async ({ tab, ref, value }) => text(await browserCommand(["select", tab, ref, value])));

  server.registerTool("press", {
    description: "Send a keyboard key or shortcut (for example Enter, Escape, Tab, Control+a), optionally focusing ref first.",
    inputSchema: {
      tab,
      key: z.string(),
      ref: ref.optional(),
      confirmDelete: z.boolean().optional().describe("Allow a held delete/removal Enter submission only after the user has explicitly approved this specific deletion."),
    },
  }, async ({ tab, key, ref, confirmDelete }) => {
    const cmd = ref ? ["press", tab, key, ref] : ["press", tab, key];
    if (confirmDelete) cmd.push("--confirm-delete");
    return text(await browserCommand(cmd));
  });

  server.registerTool("scroll", {
    description: "Scroll a tab (down, up, top, bottom, pixel delta, or element ref).",
    inputSchema: { tab, target: z.string().default("down") },
  }, async ({ tab, target }) => text(await browserCommand(["scroll", tab, target])));

  server.registerTool("batch", {
    description: "Run up to 32 sequential browser actions on one tab in a single round trip, settling and diffing once at the end.",
    inputSchema: {
      tab,
      steps: z.array(z.object({
        action: z.enum(["fill", "click", "press", "select", "scroll", "goto", "wait"]),
        ref: z.string().optional(),
        value: z.string().optional(),
        key: z.string().optional(),
        target: z.string().optional(),
        url: z.string().url().optional(),
        ms: z.number().int().min(0).max(10000).optional(),
        confirmDelete: z.boolean().optional().describe("Allow this delete/removal step only after explicit user approval."),
      })).min(1).max(32),
      confirmDelete: z.boolean().optional().describe("Allow held delete/removal steps in this batch only after explicit user approval."),
    },
  }, async ({ tab, steps, confirmDelete }) =>
    text(await browserCommand(confirmDelete ? ["batch", tab, JSON.stringify(steps), "--confirm-delete"] : ["batch", tab, JSON.stringify(steps)])));

  server.registerTool("dialog", {
    description: "Accept or dismiss an open confirm or prompt dialog on a tab.",
    inputSchema: {
      tab,
      action: z.enum(["accept", "dismiss"]),
      text: z.string().optional(),
    },
  }, async ({ tab, action, text: promptText }) =>
    text(await browserCommand(promptText !== undefined ? ["dialog", tab, action, promptText] : ["dialog", tab, action])));

  server.registerTool("console", {
    description: "Read recent browser console entries for a tab.",
    inputSchema: { tab, errorsOnly: z.boolean().optional() },
  }, async ({ tab, errorsOnly }) => text(await browserCommand(errorsOnly ? ["console", tab, "--errors"] : ["console", tab])));

  server.registerTool("net", {
    description: "Read recent network requests for a tab.",
    inputSchema: { tab, failedOnly: z.boolean().optional() },
  }, async ({ tab, failedOnly }) => text(await browserCommand(failedOnly ? ["net", tab, "--failed"] : ["net", tab])));

  server.registerTool("eval", {
    description: "Evaluate a JavaScript expression in a tab and return its JSON-serializable result.",
    inputSchema: { tab, expression: z.string() },
  }, async ({ tab, expression }) => text(await browserCommand(["eval", tab, expression])));

  server.registerTool("screenshot", {
    description: "Inspect the rendered viewport or full page as an image.",
    inputSchema: { tab, fullPage: z.boolean().optional() },
  }, async ({ tab, fullPage }) => {
    const shot = await browserCommand(fullPage ? ["screenshot", tab, "--full"] : ["screenshot", tab]);
    return {
      content: [
        { type: "image", mimeType: "image/png", data: (await readFile(shot.path)).toString("base64") },
        { type: "text", text: JSON.stringify(shot) },
      ],
    };
  });

  server.registerTool("close", {
    description: "Close a task-owned Tiller tab.",
    inputSchema: { tab },
  }, async ({ tab }) => text(await browserCommand(["close", tab])));

  server.registerTool("tabs", {
    description: "List Tiller's open tabs.",
    inputSchema: {},
  }, async () => text(await browserCommand(["tabs"])));

  server.registerTool("show", {
    description:
      "Bring Tiller's browser window onto the built-in laptop display and focus it, optionally activating a tab, showing an on-page prompt banner (message) with a desktop notification, and waiting for the user to click Done or I can't do this (wait_seconds, capped at 120s per call; loop shorter waits for longer flows). Omit message with tab and wait_seconds to check or continue waiting on an existing prompt without re-notifying.",
    inputSchema: {
      tab: tab.optional(),
      message: z.string().min(1).max(500).optional().describe("Short plain-text instruction shown to the user in the on-page Tiller banner."),
      wait_seconds: z.number().min(0).optional().describe("Seconds to wait for the user's response (capped at 120s). Pass 0 without message to check status immediately."),
    },
  }, async ({ tab, message, wait_seconds }) => {
    if (message !== undefined) {
      if (!tab) throw Error("Provide tab when passing message");
      const cmd = ["show", tab, "--message", message];
      if (wait_seconds !== undefined) cmd.push("--wait", String(wait_seconds));
      return text(await browserCommand(cmd));
    }
    if (wait_seconds !== undefined) {
      if (!tab) throw Error("Provide tab when passing wait_seconds");
      const cmd = wait_seconds > 0
        ? ["ask-status", tab, "--wait", String(wait_seconds)]
        : ["ask-status", tab];
      return text(await browserCommand(cmd));
    }
    return text(await browserCommand(tab ? ["show", tab] : ["show"]));
  });

  server.registerTool("hide", {
    description: "Move Tiller's browser window back to its hidden workspace (special:tiller). Call when the user no longer needs to see the window.",
    inputSchema: {},
  }, async () => text(await browserCommand(["hide"])));

  server.registerTool("apps", {
    description: "Discover supported connected apps or inspect the input schema of one tool.",
    inputSchema: { name: z.string().optional() },
  }, async ({ name }) => text(await appCommand(name ? ["apps", name] : ["apps"], undefined, { keepAlive: true })));

  server.registerTool("app_flow", {
    description: "Run an authorized sequence of connected app operations. $from references a prior result field.",
    inputSchema: {
      steps: z.array(z.object({ tool: z.string(), args: z.record(z.unknown()).optional() })).min(1).max(32),
      write: z.boolean().optional(),
    },
  }, async ({ steps, write }) => text(await appCommand(write ? ["flow", "--write"] : ["flow"], steps, { keepAlive: true })));

  const cleanup = () => closeSharedAppClient();
  process.once("exit", cleanup);
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
  await server.connect(new StdioServerTransport());
}
