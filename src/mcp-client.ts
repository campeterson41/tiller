import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export async function mcpClient(verb: string, args: string[]) {
  const call = verb === "mcp-call";
  const name = call ? args.shift() : null;
  const [mode,target,...parameters] = args;
  if (!target || !["--","--url"].includes(mode) || (mode === "--url" && parameters.length) || (call && !name))
    throw Error("Expected [TOOL] -- PROGRAM [ARG...] or [TOOL] --url ENDPOINT");
  let input: Record<string,unknown> = {};
  if (call && !process.stdin.isTTY) {
    let data = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      data += chunk;
      if (data.length > 1_000_000) throw Error("Tool arguments exceed 1 MB");
    }
    input = JSON.parse(data.trim() || "{}");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("Expected a JSON object");
  }
  const transport = mode === "--" ? new StdioClientTransport({command:target,args:parameters}) :
    new StreamableHTTPClientTransport(new URL(target));
  const client = new Client({name:"tiller",version:"0.3.0"});
  try {
    await client.connect(transport);
    if (name) {
      const result = await client.callTool({name,arguments:input});
      if (result.isError) process.exitCode = 1;
      return result;
    }
    const tools = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools({cursor});
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  } finally { await client.close(); }
}
