// Where Tiller keeps things. TILLER_HOME puts everything under one root
// (used by tests); otherwise the XDG locations are used.

import { mkdirSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

export interface Paths {
  data: string;
  state: string;
  config: string;
  run: string;
  profile: string;
  downloads: string;
  shots: string;
  logs: string;
  routes: string;
  socket: string;
  daemonInfo: string;
  daemonLog: string;
  policy: string;
  sessions: string;
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = homedir();
  const root = env.TILLER_HOME;
  const data = root ? join(root, "data") : join(env.XDG_DATA_HOME || join(home, ".local/share"), "tiller");
  const state = root ? join(root, "state") : join(env.XDG_STATE_HOME || join(home, ".local/state"), "tiller");
  const config = root ? join(root, "config") : join(env.XDG_CONFIG_HOME || join(home, ".config"), "tiller");
  const run = root
    ? join(root, "run")
    : join(env.XDG_RUNTIME_DIR || join(tmpdir(), `tiller-${userInfo().uid}`), "tiller");
  return {
    data,
    state,
    config,
    run,
    profile: join(data, "profile"),
    downloads: join(data, "downloads"),
    shots: join(data, "shots"),
    logs: join(state, "log"),
    routes: join(config, "routes"),
    socket: join(run, "sock"),
    daemonInfo: join(state, "daemon.json"),
    daemonLog: join(state, "daemon.log"),
    policy: join(config, "policy.json"),
    sessions: join(state, "sessions.json"),
  };
}

export function ensureDirs(paths: Paths): void {
  for (const dir of [paths.data, paths.state, paths.config, paths.run, paths.profile, paths.downloads, paths.shots, paths.logs, paths.routes]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
