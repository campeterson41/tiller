<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/tiller-lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/tiller-lockup-light.svg" />
    <img alt="Tiller" src="assets/tiller-lockup-dark.svg" width="420" />
  </picture>
</p>

<p align="center">
  An invisible, agent-operated headless Chromium daemon, CLI, and MCP server.<br />
  Compact semantic outlines, tiny post-action diffs, single-round-trip batch actions, and parallel tab isolation.
</p>

## Why Tiller

Traditional browser automation tools were built for human-authored test suites, not LLM tool loops. Every extra round trip and every full-page accessibility dump costs wall-clock time and context tokens.

Tiller keeps one headless Chromium daemon running on demand over a Unix socket and talks to Chrome DevTools Protocol directly over `--remote-debugging-pipe`:

- **Single-round-trip `batch` actions:** Chain up to 32 `fill`, `click`, `select`, `press`, `scroll`, `goto`, and `wait` steps in one call, settling and diffing once at the end.
- **Compact semantic outlines and tiny diffs:** Numbered element references (`e1`, `e2`, ...) strip layout noise. After an action, Tiller returns only what changed instead of resending the entire page tree.
- **Shared multi-agent daemon:** Multiple agents run independent tabs concurrently inside one browser process while same-tab commands stay serialized.
- **Built-in consequence guardrails:** Heuristic checks hold clicks or Enter submissions that appear to `pay`, `send`, or `delete` for human review.
- **Native MCP server (`tiller mcp`):** Exposes 18 browser and connected-app tools over stdio, including inline PNG screenshots and a warm app client.

## Benchmark Snapshot (v0.3.0)

Measured locally on Linux (Node v26.13.1, Chromium 155, Playwright 1.64.1) against deterministic local HTTP fixtures:

| Benchmark | Tiller MCP | Playwright baseline | Comparison |
| :--- | ---: | ---: | :--- |
| **4-step interactive form** (`batch` vs cold script) | **93.6 ms** | 1,039.4 ms | **11.1x faster** |
| **4-step interactive form** (`batch` vs warm in-process) | **93.6 ms** | 221.9 ms | **2.4x faster** |
| **40-row dashboard click update** (payload size) | **49 B diff** (216 B JSON) | 17,763 B full ARIA | **362.5x smaller diff** |
| **Heavy page (120 cards) initial read** (payload size) | **6,919 B** (~1.7k tok) | 25,326 B ARIA / 81,234 B HTML | **3.7x vs ARIA / 11.7x vs HTML** |
| **Viewport PNG screenshot** (`/heavy`) | **46.9 ms** (inline base64) | 53.5 ms (buffer) | **1.14x faster** |
| **Dashboard `goto`** (existing tab) | **183.7 ms** | 230.7 ms | **1.26x faster** |
| **Warm `apps` discovery** (MCP vs CLI) | **0.7 ms** | 768.5 ms (Tiller CLI) | **1,098x faster** |

**Where Playwright still wins:** raw heavy-DOM `goto` (`202.7 ms` ARIA vs `344.5 ms`), one-time cold start (`182.8 ms` headless shell vs `1,436.3 ms` daemon startup, paid once per session), and in-process 4-tab bursts sharing one browser (`278.9 ms` vs `482.3 ms`).

## Requirements

- **Node.js 24+** (uses native TypeScript execution)
- **Chromium** (or Chrome) installed locally, or point `TILLER_CHROMIUM` to a binary

## Install

```bash
git clone https://github.com/campeterson41/tiller.git
cd tiller
npm install
ln -sf "$(pwd)/bin/tiller" ~/.local/bin/tiller
```

Verify the installation:

```bash
npm run typecheck
npm test
```

## MCP Setup

Register `tiller mcp` with any MCP-compatible client (Claude Code, Codex, Antigravity, etc.):

```json
{
  "mcpServers": {
    "tiller": {
      "command": "/path/to/tiller/bin/tiller",
      "args": ["mcp"]
    }
  }
}
```

### Exposed MCP tools

`open`, `goto`, `read`, `click`, `fill`, `select`, `press`, `scroll`, `batch`, `dialog`, `console`, `net`, `eval`, `screenshot`, `close`, `tabs`, `apps`, `app_flow`.

## CLI Quickstart

```bash
# Open a page and get a compact outline with element refs (e1, e2, ...)
tiller open https://example.com

# Chain multiple form actions in one round trip
tiller batch <TAB_ID> <<'EOF'
[
  {"action": "fill", "ref": "e3", "value": "42"},
  {"action": "select", "ref": "e5", "value": "Pro Plan"},
  {"action": "click", "ref": "e6"}
]
EOF

# Capture a viewport or full-page screenshot
tiller screenshot <TAB_ID> --full

# Inspect console errors, failed network requests, or run JS
tiller console <TAB_ID> --errors
tiller net <TAB_ID> --failed
tiller eval <TAB_ID> "document.title"

# Close your tab (or stop the shared daemon when all tasks are done)
tiller close <TAB_ID>
tiller stop
```

An operator skill is included at [skill/tiller/SKILL.md](skill/tiller/SKILL.md) for agent harnesses that load skills.

## Configuration

- `TILLER_CHROMIUM`: Path to the Chromium binary (defaults to `~/.local/bin/chromium` if present, then searches `PATH`).
- `TILLER_HOME`: Override all state/data/socket paths under a single root (useful for isolated runs and tests).
- `TILLER_EXTENSIONS`: Optional comma-separated list of unpacked extension directories to keep loaded (extensions are disabled by default).
- `TILLER_TMPDIR`: Temporary directory for Chromium sockets (defaults to `/tmp`).

## Architecture

- `bin/tiller`: Node 24+ native TypeScript CLI entry point.
- `src/daemon.ts`, `src/client.ts`, `src/command-queue.ts`: On-demand `flock`-guarded Unix-socket daemon with per-tab concurrency and browser-level barriers.
- `src/launch.ts`, `src/cdp.ts`, `src/browser.ts`, `src/tab.ts`: Direct CDP over `--remote-debugging-pipe` with network, console, dialog, and mutation-observer settle tracking.
- `src/snapshot.ts`, `src/diff.ts`, `src/guard.ts`, `src/commands.ts`: Semantic accessibility outline, incremental snapshot diffs, consequence guard, and tab actions.
- `src/mcp.ts`, `src/mcp-client.ts`, `src/apps.ts`, `src/app-client.ts`: Stdio MCP server/client and warm connected-app workflow runner.

## License

[MIT](LICENSE)
