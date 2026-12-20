import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { harnessVersion } from "../tasks/adapters.js";
import { checkClaude } from "./claude-check.js";
import { checkCodex } from "./codex-check.js";
import type { CheckContext, CheckOutcome } from "./harness.js";
import { checkVibe } from "./vibe-check.js";
import { parseVersion, type DeliveryVersions, type GatedAdapter } from "./versions.js";

const CHECKS: Record<GatedAdapter, (ctx: CheckContext) => Promise<CheckOutcome>> = {
  "codex-v1": checkCodex,
  "claude-v1": checkClaude,
  "vibe-v1": checkVibe,
};

export type CheckResult = CheckOutcome & { adapter: GatedAdapter; version: string | null };

/**
 * Run one adapter's delivery check against the installed harness, in a throwaway
 * directory and private tmux server, and record the result for that exact version.
 * Never touches the operator's harness configuration or sessions.
 */
export async function runDeliveryCheck(opts: {
  adapter: GatedAdapter;
  executable: string;
  agentEnv: NodeJS.ProcessEnv;
  versions: DeliveryVersions;
  timeoutMs?: number;
  /** Check stall reporting instead: the delivered turn fails, and nothing is recorded. */
  stall?: boolean;
}): Promise<CheckResult> {
  const version = parseVersion(harnessVersion(opts.executable));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switchboard-check-"));
  let outcome: CheckOutcome;
  try {
    // Only PATH comes from the agent environment; HOME and every harness home are private.
    outcome = await CHECKS[opts.adapter]({
      dir, executable: opts.executable, timeoutMs: opts.timeoutMs ?? 90_000, stall: opts.stall,
      env: { PATH: opts.agentEnv.PATH ?? "", HOME: dir, LANG: opts.agentEnv.LANG ?? "C.UTF-8" },
    });
  } catch (err) {
    outcome = { passed: false, detail: `check error: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    // Cleanup never decides the result: a directory that will not go is logged and left.
    const left = await removeTree(dir);
    if (left) console.log(`[delivery] check directory ${dir} not removed: ${left}`);
  }
  if (version && !opts.stall) opts.versions.record(opts.adapter, version, { passed: outcome.passed, at: Date.now(), detail: outcome.detail });
  return { ...outcome, adapter: opts.adapter, version };
}

/**
 * Harnesses leave read-only directories behind (Vibe's plugin cache); make them writable
 * first. Retried, since a late write can still land; returns the last error, if any.
 */
async function removeTree(dir: string): Promise<string | null> {
  const writable = (p: string) => {
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory()) return;
      fs.chmodSync(p, st.mode | 0o700);
      for (const name of fs.readdirSync(p)) writable(path.join(p, name));
    } catch { /* best effort */ }
  };
  let error = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 500));
    try {
      writable(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      return null;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
  return error;
}
