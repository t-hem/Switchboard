import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";

import type { DeliveryFixture } from "./fixture.js";

export type CheckContext = {
  /** A private, empty directory the check may use and the caller removes. */
  dir: string;
  /** Reject the delivered turn and pass only if the adapter reports the stall. */
  stall?: boolean;
  /** The installed harness executable being checked. */
  executable: string;
  /** The agent environment (PATH etc.) a real launch would get. */
  env: Record<string, string>;
  timeoutMs: number;
};

export type CheckOutcome = {
  passed: boolean;
  /** One line on what was observed, for the log and the recorded result. */
  detail: string;
  /** The final terminal screen when the check failed. */
  screen?: string;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run a harness TUI in its own tmux server (never the operator's) until the fixture
 * has both pieces of evidence, the pane exits, or the time runs out.
 */
export async function runInPrivateTmux(
  ctx: CheckContext,
  fixture: DeliveryFixture,
  launch: { argv: string[]; env: Record<string, string> },
): Promise<CheckOutcome> {
  fixture.stall = !!ctx.stall;
  const socket = path.join(ctx.dir, "tmux.sock");
  const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], { encoding: "utf8", timeout: 5000 });
  const env = Object.entries({ ...launch.env, TERM: "xterm-256color" }).map(([k, v]) => `${k}=${v}`);
  tmux("new-session", "-d", "-s", "check", "-x", "160", "-y", "45", "-c", ctx.dir,
    "/usr/bin/env", "-i", ...env, ...launch.argv);
  tmux("set-option", "-t", "check", "remain-on-exit", "on");
  const screen = () => { try { return tmux("capture-pane", "-p", "-t", "check"); } catch { return ""; } };
  const dead = () => { try { return tmux("display", "-p", "-t", "check", "#{pane_dead}").trim() === "1"; } catch { return true; } };
  try {
    const until = Date.now() + ctx.timeoutMs;
    while (Date.now() < until && !fixture.passed && !dead()) await sleep(250);
    // An acknowledgement can trail the model request by a poll interval.
    if (!fixture.passed && fixture.markerSeen) await sleep(3000);
    const detail = `claims=${fixture.claims} modelRequests=${fixture.modelRequests} markerSeen=${fixture.markerSeen} ack=${JSON.stringify(fixture.ack?.outcome ?? null)} retired=${fixture.retired} turns=${JSON.stringify(fixture.turns)}${dead() ? " paneExited" : ""}`;
    return fixture.passed ? { passed: true, detail } : { passed: false, detail, screen: screen().replace(/\n+$/, "") };
  } finally {
    // The pane's process leads its own session; everything the harness started stays in it.
    let sid = 0;
    try { sid = Number(tmux("display", "-p", "-t", "check", "#{pane_pid}").trim()); } catch { /* pane gone */ }
    try { tmux("kill-server"); } catch { /* already gone */ }
    if (sid > 0) await settle(sid);
  }
}

const alive = (sid: number) => spawnSync("pgrep", ["-s", String(sid)], { stdio: "ignore" }).status === 0;

/**
 * Wait for every process of the check's session to exit. Stopping tmux only signals
 * them, and a harness writes its config as it shuts down (Claude rewrote .claude.json
 * mid-cleanup once), so deleting the check directory straight away races that write.
 * Stragglers are this check's own processes, so they are killed after a grace period:
 * Linux does not reuse a PID while it still names a live session, so a session that
 * pgrep still finds is this one.
 */
async function settle(sid: number): Promise<void> {
  for (let waited = 0; alive(sid) && waited < 5000; waited += 100) await sleep(100);
  if (!alive(sid)) return;
  spawnSync("pkill", ["-KILL", "-s", String(sid)], { stdio: "ignore" });
  for (let waited = 0; alive(sid) && waited < 2000; waited += 100) await sleep(100);
}
