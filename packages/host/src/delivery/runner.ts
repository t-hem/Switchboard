import { randomUUID } from "node:crypto";

import type { AgentRegistry } from "../registry.js";
import { promptHarness } from "../tasks/prompt.js";
import { runDeliveryCheck } from "./check.js";
import type { DeliveryStatus, DeliveryVersions } from "./versions.js";

export type CheckRun = {
  id: string;
  agent: string;
  adapter: string;
  version: string | null;
  state: "running" | "passed" | "failed";
  detail?: string;
  startedAt: number;
  finishedAt?: number;
};

/**
 * Runs delivery checks for the daemon and reports version drift in the log, where an operator or a
 * log monitor can see it:
 *
 *   [delivery] codex: codex-cli 0.177.4 is unverified for codex-v1 (verified: 0.174.0); follow-up delivery is off. Check: POST /delivery-checks/codex
 *
 * Checks run in parallel: each owns a private directory, tmux server and model fixture.
 * Only the same harness binary is not checked twice at once, since both runs would
 * record a result for the same version.
 */
export class DeliveryCheckRunner {
  readonly #runs: CheckRun[] = [];
  readonly #running = new Set<string>();
  readonly #lastLogged = new Map<string, string>();

  constructor(private readonly registry: AgentRegistry, private readonly versions: DeliveryVersions) {}

  list(): CheckRun[] { return [...this.#runs].reverse(); }

  #status(agent: string): { harnessStatus: DeliveryStatus; executable: string } | { error: string; status: number } {
    const def = this.registry.resolved(agent);
    if (!def) return { error: `unknown agent: ${agent}`, status: 404 };
    const executable = this.registry.executablePath(agent);
    if (!executable) return { error: `agent is not installed on this host: ${agent}`, status: 400 };
    const status = this.versions.forAgent(promptHarness(def.cmd, def.args), executable);
    if (!status) return { error: `agent has no version-gated delivery adapter: ${agent}`, status: 400 };
    return { harnessStatus: status, executable };
  }

  start(agent: string): CheckRun | { error: string; status: number } {
    const found = this.#status(agent);
    if ("error" in found) return found;
    const lock = `${found.harnessStatus.adapter}\u0000${found.executable}`;
    if (this.#running.has(lock)) return { error: `a delivery check of ${agent} is already running`, status: 409 };
    this.#running.add(lock);
    const run: CheckRun = { id: randomUUID(), agent, adapter: found.harnessStatus.adapter, version: found.harnessStatus.version, state: "running", startedAt: Date.now() };
    this.#runs.push(run);
    if (this.#runs.length > 20) this.#runs.shift();
    console.log(`[delivery] checking ${agent} ${run.version ?? "(unknown version)"} against ${run.adapter}`);
    void runDeliveryCheck({ adapter: run.adapter as DeliveryStatus["adapter"], executable: found.executable, agentEnv: this.registry.env, versions: this.versions })
      .then((result) => {
        run.state = result.passed ? "passed" : "failed";
        run.detail = result.detail;
        console.log(`[delivery] check ${run.state}: ${agent} ${run.version} ${run.adapter} (${result.detail})`);
        if (!result.passed && result.screen) console.log(`[delivery] final screen:\n${result.screen.split("\n").filter((l) => l.trim()).slice(-15).join("\n")}`);
      })
      .catch((err: unknown) => {
        run.state = "failed";
        run.detail = `check error: ${err instanceof Error ? err.message : String(err)}`;
        console.log(`[delivery] check failed: ${agent} ${run.version} ${run.adapter} (${run.detail})`);
      })
      .finally(() => { run.finishedAt = Date.now(); this.#running.delete(lock); this.watch(); });
    return run;
  }

  /** Log each agent's delivery status when it differs from what was last logged. */
  watch(): void {
    for (const { name, available } of this.registry.list()) {
      if (!available) continue;
      const found = this.#status(name);
      if ("error" in found) continue;
      const s = found.harnessStatus;
      const key = `${s.version}:${s.status}`;
      if (this.#lastLogged.get(name) === key) continue;
      this.#lastLogged.set(name, key);
      if (s.status === "verified") console.log(`[delivery] ${name}: ${s.version} is verified for ${s.adapter}; follow-up delivery is on.`);
      else console.log(`[delivery] ${name}: ${s.version ?? "unknown version"} is ${s.status} for ${s.adapter} (verified: ${s.verifiedVersions.join(", ")}); follow-up delivery is off. Check: POST /delivery-checks/${encodeURIComponent(name)}`);
    }
  }
}
