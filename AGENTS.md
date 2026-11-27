# Tiller

Agent-operated Chromium browser daemon, CLI (`tiller`), MCP server (`tiller mcp`), desktop launcher (`tiller.desktop`), and operator skill (`skill/tiller/SKILL.md`). Runs headed by default in a hidden Hyprland special workspace (`special:tiller`) until shown on demand, with `TILLER_HEADLESS=1` opt-out for pure headless runs.

## Architecture

- `bin/tiller`: Node 24+ native TypeScript CLI entry point.
- `src/daemon.ts`, `src/client.ts`, `src/command-queue.ts`: On-demand Unix-socket daemon (`flock`-guarded) with per-tab concurrency, browser-level barriers (`screenshot`, `show`, `hide`, `toggle`, `tabs`, `history`, `stop`), and automatic Chromium relaunch if the user closes the window.
- `src/launch.ts`, `src/cdp.ts`, `src/browser.ts`, `src/tab.ts`: Headed-by-default Chromium (`TILLER_HEADLESS=1` opt-out) over `--remote-debugging-pipe`, tracking network, console, dialogs, and mutation-observer settle detection.
- `src/window.ts`, `src/desktop.ts`: Hyprland window placement (`special:tiller` silent background rule, `show` on the built-in laptop display, `hide`, `toggle`) and `.desktop` launcher generator (`install-desktop`).
- `src/snapshot.ts`, `src/diff.ts`, `src/guard.ts`, `src/commands.ts`: Semantic accessibility outline with stable `eN` refs, compact diffs, consequence guard (`pay`, `send`, `delete`), and tab/window actions (`open`, `goto`, `back`, `forward`, `reload`, `read`, `click`, `fill`, `select`, `press`, `scroll`, `batch`, `dialog`, `console`, `net`, `eval`, `screenshot`, `show`, `hide`, `toggle`, `close`, `tabs`, `history`).
- `src/apps.ts`, `src/app-client.ts`: Bounded connector workflow runner over `codex app-server --stdio` (kept warm inside `tiller mcp`).
- `src/mcp.ts`, `src/mcp-client.ts`, `src/terminal.ts`, `src/profile-marker.ts`, `src/profile-tab.mjs`: Stdio MCP server/client, local CLI/SSH/HTTP helpers, and fallback regular-profile task-window helper with 2-minute unclaimed auto-close.

## Verification

Run both before committing:

```bash
npm run typecheck
npm test
```

Keep tests isolated with `TILLER_HOME` pointing to a temp directory (and `TILLER_HEADLESS=1` when a visible window is not needed) so any live daemon and `~/.local/share/tiller` state stay untouched.

## Conventions

- Keep downloads confined to `paths.downloads` using `basename()` and keep secrets out of CLI arguments and `actions.jsonl`.
- Use American spelling and avoid em dashes in docs and comments.
- Keep `skill/tiller/SKILL.md` updated whenever CLI or MCP tools change.
