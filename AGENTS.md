# Tiller

Agent-operated headless Chromium daemon, CLI (`tiller`), MCP server (`tiller mcp`), and operator skill (`skill/tiller/SKILL.md`).

## Architecture

- `bin/tiller`: Node 24+ native TypeScript CLI entry point.
- `src/daemon.ts`, `src/client.ts`, `src/command-queue.ts`: On-demand Unix-socket daemon (`flock`-guarded) with per-tab concurrency and browser-level barriers (`screenshot`, `tabs`, `history`, `stop`).
- `src/launch.ts`, `src/cdp.ts`, `src/browser.ts`, `src/tab.ts`: Headless Chromium over `--remote-debugging-pipe`, tracking network, console, dialogs, and mutation-observer settle detection.
- `src/snapshot.ts`, `src/diff.ts`, `src/guard.ts`, `src/commands.ts`: Semantic accessibility outline with stable `eN` refs, compact diffs, consequence guard (`pay`, `send`, `delete`), and tab actions (`open`, `goto`, `back`, `forward`, `reload`, `read`, `click`, `fill`, `select`, `press`, `scroll`, `batch`, `dialog`, `console`, `net`, `eval`, `screenshot`, `close`, `tabs`, `history`).
- `src/apps.ts`, `src/app-client.ts`: Bounded connector workflow runner over `codex app-server --stdio` (kept warm inside `tiller mcp`).
- `src/mcp.ts`, `src/mcp-client.ts`, `src/terminal.ts`, `src/profile-marker.ts`, `src/profile-tab.mjs`: Stdio MCP server/client, local CLI/SSH/HTTP helpers, and regular-profile task-window helper.

## Verification

Run both before committing:

```bash
npm run typecheck
npm test
```

Keep tests isolated with `TILLER_HOME` pointing to a temp directory so any live daemon and `~/.local/share/tiller` state stay untouched.

## Conventions

- Keep downloads confined to `paths.downloads` using `basename()` and keep secrets out of CLI arguments and `actions.jsonl`.
- Use American spelling and avoid em dashes in docs and comments.
- Keep `skill/tiller/SKILL.md` updated whenever CLI or MCP tools change.
