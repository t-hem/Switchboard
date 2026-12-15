import fs from "node:fs";
import path from "node:path";

import { harnessVersion, vibePython } from "../tasks/adapters.js";
import type { PromptHarness } from "../tasks/prompt.js";

/**
 * Which harness versions a version-sensitive delivery adapter may run against.
 *
 * The Codex, Claude and Vibe adapters sit on interfaces their harnesses do not promise
 * to keep (Codex's experimental app-server and `--remote`, Vibe's launcher and
 * app-server RPC, Claude's hook and session flags), so each one is enabled only for a
 * version that has passed the delivery check. A version is verified when it is in the
 * built-in list below (checked and committed) or when the check passed on this machine
 * (`delivery-checks.json` beside host.json; machine-local, never synced). Pi's adapter is
 * an extension on a documented API and is not gated here.
 */
export type GatedAdapter = "codex-v1" | "claude-v1" | "vibe-v1";

export const BUILT_IN_VERIFIED: Record<GatedAdapter, readonly string[]> = {
  "codex-v1": ["0.174.0", "0.177.4"],
  "claude-v1": ["2.1.340", "2.1.347"],
  "vibe-v1": ["3.2.1", "3.2.3"],
};

export function gatedAdapter(harness: PromptHarness | undefined): GatedAdapter | undefined {
  return harness === "codex" ? "codex-v1" : harness === "claude" ? "claude-v1" : harness === "vibe" ? "vibe-v1" : undefined;
}

/** The first x.y.z in a harness's `--version` output, e.g. "codex-cli 0.177.4". */
export function parseVersion(output: string): string | null {
  return /\b(\d+\.\d+\.\d+)\b/.exec(output)?.[1] ?? null;
}

export type CheckRecord = { passed: boolean; at: number; detail: string };
type RecordFile = { version: 1; checks: Partial<Record<GatedAdapter, Record<string, CheckRecord>>> };

export type DeliveryStatus = {
  adapter: GatedAdapter;
  /** The installed version, or null when `--version` gave nothing usable. */
  version: string | null;
  /** verified: delivery is on. unverified: never checked here. failed: the last check failed. */
  status: "verified" | "unverified" | "failed";
  verifiedVersions: string[];
  lastCheck?: CheckRecord;
};

export class DeliveryVersions {
  #cache: { mtime: number; data: RecordFile } | null = null;
  constructor(private readonly file: string) {}

  static in(dir: string): DeliveryVersions {
    return new DeliveryVersions(path.join(dir, "delivery-checks.json"));
  }

  #load(): RecordFile {
    let mtime = -1;
    try { mtime = fs.statSync(this.file).mtimeMs; } catch { /* none yet */ }
    if (this.#cache?.mtime === mtime) return this.#cache.data;
    let data: RecordFile = { version: 1, checks: {} };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as RecordFile;
      if (raw?.version === 1 && raw.checks && typeof raw.checks === "object") data = raw;
    } catch { /* missing or unreadable */ }
    this.#cache = { mtime, data };
    return data;
  }

  record(adapter: GatedAdapter, version: string, result: CheckRecord): void {
    const data = structuredClone(this.#load());
    (data.checks[adapter] ??= {})[version] = result;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  status(adapter: GatedAdapter, version: string | null): DeliveryStatus {
    const checks = this.#load().checks[adapter] ?? {};
    const verifiedVersions = [...new Set([...BUILT_IN_VERIFIED[adapter],
      ...Object.entries(checks).filter(([, r]) => r.passed).map(([v]) => v)])];
    const lastCheck = version ? checks[version] : undefined;
    // A failed local check overrides the built-in list: this machine saw it fail.
    const status = version && lastCheck && !lastCheck.passed ? "failed"
      : version && verifiedVersions.includes(version) ? "verified" : "unverified";
    return { adapter, version, status, verifiedVersions, ...(lastCheck && { lastCheck }) };
  }

  /** Status for an installed agent, or undefined when it has no gated adapter. */
  forAgent(harness: PromptHarness | undefined, executable: string): DeliveryStatus | undefined {
    const adapter = gatedAdapter(harness);
    if (!adapter || !executable) return undefined;
    if (adapter === "vibe-v1" && !vibePython(executable)) return undefined;
    return this.status(adapter, parseVersion(harnessVersion(executable)));
  }
}
