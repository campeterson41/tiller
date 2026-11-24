import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AppClient } from "./app-client.ts";
import { ensureDirs, resolvePaths } from "./paths.ts";

// Explicit capabilities keep the connector surface bounded. Arbitrary APIs,
// messages, deployments, sharing and credential operations are excluded.
const capabilities: Record<string, string[]> = {
  gmail: ["get_profile","list_labels","search_email_ids","search_emails","read_email","read_email_thread","list_drafts","create_draft","update_draft"],
  google_calendar: ["get_profile","list_calendars","search_events","get_availability"],
  google_drive: ["get_profile","search","get_file_metadata","list_folder_page","get_document_text","get_spreadsheet_range","get_presentation_text","create_folder"],
  github: ["get_profile","list_repositories","get_repo","search_issues","search_prs","fetch_pr","list_recent_issues"],
  slack: ["slack_list_workspaces","slack_search_channels","slack_search_public_and_private","slack_read_channel","slack_read_thread"],
  vercel: ["list_teams","list_projects","list_deployments"],
  canva: ["search-designs","read-design","list-folder-items"],
  figma: ["get_profile_for_chatgpt","get_screenshot"],
  sites: ["list_projects","list_sites","get_site","get_deployment_status"],
  chatgpt_space: ["list_spaces","list_pages","find_pages","read_page"]
};
const writes = new Set(["gmail.create_draft","gmail.update_draft","google_drive.create_folder"]);
const allowed = new Set(Object.entries(capabilities).flatMap(([app, tools]) => tools.map(tool => app + "." + tool)));

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
function object(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function resolveInput(value: Json, results: Json[]): Json {
  if (Array.isArray(value)) return value.map(item => resolveInput(item, results));
  if (!object(value)) return value;
  if (Object.hasOwn(value, "$from")) {
    const path = value.$from;
    if (Object.keys(value).length !== 1 || !Array.isArray(path) || !Number.isInteger(path[0]) ||
        Number(path[0]) < 0 || Number(path[0]) >= results.length) throw Error("Invalid prior step reference");
    let current: any = results[path[0] as number];
    for (const part of path.slice(1)) {
      if ((typeof part !== "string" && !Number.isInteger(part)) || !current ||
          typeof current !== "object" || !Object.hasOwn(current, String(part))) throw Error("Missing prior result field");
      current = current[String(part)];
    }
    return current;
  }
  return Object.fromEntries(Object.entries(value).map(([key, val]) => [key, resolveInput(val, results)]));
}

interface Step { tool: string; args?: Record<string, Json> }
export function validateSteps(input: unknown, allowWrite: boolean): Step[] {
  if (!Array.isArray(input) || !input.length || input.length > 32) throw Error("Expected 1 to 32 app steps");
  for (const step of input) {
    if (!object(step) || !allowed.has(step.tool) || (step.args !== undefined && !object(step.args)))
      throw Error("Unsupported app step. Use tiller apps to list supported tools.");
    if (Object.keys(step).some(key => !["args","tool"].includes(key))) throw Error("Unknown workflow step field");
    if (writes.has(step.tool) && !allowWrite) throw Error("This app operation requires --write");
  }
  return input;
}

async function readInput() {
  let text = "";
  if (process.stdin.isTTY) return {};
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 1_000_000) throw Error("App input exceeds 1 MB");
  }
  return text.trim() ? JSON.parse(text) : {};
}

let sharedClient: AppClient | null = null;
let sharedInventory: { tools: Record<string, any>; fetchedAt: number } | null = null;
const INVENTORY_TTL_MS = 60_000;

export function closeSharedAppClient(): void {
  sharedClient?.close();
  sharedClient = null;
  sharedInventory = null;
}

export async function appCommand(args: string[], suppliedInput?: unknown, options: { keepAlive?: boolean } = {}) {
  const [verb, ...rest] = args;
  const write = rest.includes("--write");
  const names = rest.filter(arg => arg !== "--write");
  const valid = verb === "apps" ? !write && names.length <= 1 :
    verb === "app" ? names.length === 1 : verb === "flow" && names.length === 0;
  if (!valid) throw Error("Usage: tiller apps [APP|TOOL], tiller app TOOL [--write], or tiller flow [--write]");
  const input = verb === "apps" ? null : suppliedInput ?? await readInput();
  const steps = verb === "apps" ? [] : validateSteps(verb === "app" ? [{tool:names[0],args:input}] : input,write);
  const keepAlive = !!options.keepAlive;
  const client = keepAlive
    ? (sharedClient?.alive ? sharedClient : (sharedClient = new AppClient()))
    : new AppClient();
  try {
    const threadId = await client.start();
    let tools: Record<string, any>;
    if (keepAlive && sharedInventory && Date.now() - sharedInventory.fetchedAt < INVENTORY_TTL_MS) {
      tools = sharedInventory.tools;
    } else {
      const inventory = await client.request("mcpServerStatus/list", {
        threadId, serverName: "codex_apps", detail: "toolsAndAuthOnly"
      });
      const server = inventory.data.find((item: any) => item.name === "codex_apps");
      if (!server || server.toolsError) throw Error("Connected app catalog unavailable");
      tools = server.tools;
      if (keepAlive) sharedInventory = { tools, fetchedAt: Date.now() };
    }
    const available = [...allowed].filter(name => Object.hasOwn(tools,name));
    if (available.length === 0) throw Error("The connected app catalog has no supported Tiller operations");
    if (verb === "apps") {
      if (!names.length) return Object.fromEntries(Object.keys(capabilities).map(app =>
        [app,available.filter(name => name.startsWith(app + "."))]).filter(([,list]) => list.length));
      if (available.includes(names[0])) {
        const tool = tools[names[0]];
        return {tool:names[0],write:writes.has(names[0]),description:tool.description,input:tool.inputSchema};
      }
      if (!Object.hasOwn(capabilities,names[0])) throw Error("Unknown or unavailable app or tool");
      return available.filter(name => name.startsWith(names[0] + "."));
    }
    for (const step of steps) if (!available.includes(step.tool)) throw Error("Unavailable app tool: " + step.tool);
    const paths = resolvePaths();
    ensureDirs(paths);
    const flow = randomUUID();
    const results: Json[] = [];
    const audit = (step: number, action: string, outcome: string) => appendFileSync(join(paths.logs,"actions.jsonl"),
      JSON.stringify({ time:new Date().toISOString(), flow, step, action, outcome }) + "\n", {mode:0o600});
    for (const [index, step] of steps.entries()) {
      try {
        const toolArgs = resolveInput(step.args ?? {},results);
        audit(index,step.tool,"requested");
        const response = await client.request("mcpServer/tool/call", {
          threadId, server:"codex_apps", tool:step.tool, arguments:toolArgs
        });
        if (response.isError) {
          const detail = response.content?.find((block: any) => block.type === "text")?.text;
          throw Error(detail || "Connected app reported an error");
        }
        let result = response.structuredContent ?? response.content;
        if (response.structuredContent == null && response.content?.length === 1 && response.content[0].type === "text") {
          const text = response.content[0].text;
          try { result = JSON.parse(text); } catch { result = text; }
        }
        results.push(result);
        audit(index,step.tool,"completed");
      } catch (error) {
        audit(index,step.tool,"unconfirmed");
        throw Error(`Step ${index} (${step.tool}): ${String(error)}. ${index} earlier step(s) completed. No automatic retry.`);
      }
    }
    return verb === "app" ? results[0] : {flow,results};
  } catch (error) {
    if (keepAlive && !client.alive) closeSharedAppClient();
    throw error;
  } finally {
    if (!keepAlive) client.close();
  }
}
