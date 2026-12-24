// Harness Bridge adapters on this host: the ones shipped inside the harness-bridge package, plus
// any extra roots host.json names. Maps an agent's executable to its adapter and caches each
// adapter's probe. Harness specifics live in the adapters, never here.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAdapters, probe, type Discovery, type InstalledAdapter } from "harness-bridge/host";

/** The adapters directory inside the installed harness-bridge package. */
export function bundledAdapterRoot(): string {
  // The package's main entry is dist/index.js; adapters/ sits next to dist/.
  const entry = fileURLToPath(import.meta.resolve("harness-bridge"));
  return path.join(path.dirname(path.dirname(entry)), "adapters");
}

export type BridgeProbe = {
  adapter: string;
  revision: number;
  installed: boolean;
  version?: string;
  capabilities: string[];
  reasons?: { capability: string; message: string }[];
};

export class BridgeAdapters {
  readonly discovery: Discovery;
  readonly #env: () => NodeJS.ProcessEnv;
  readonly #probes = new Map<string, { stamp: string; result: Promise<BridgeProbe> }>();
  readonly #missingNamed = new Set<string>();

  /** env: the agent environment (PATH and all), the same one spawns use. */
  constructor(env: () => NodeJS.ProcessEnv, extraRoots: string[] = []) {
    this.#env = env;
    this.discovery = discoverAdapters([bundledAdapterRoot(), ...extraRoots.filter((r) => path.isAbsolute(r))]);
    for (const p of this.discovery.problems) console.log(`[bridge] adapter ignored: ${p.dir}: ${p.message}`);
    for (const a of this.discovery.ambiguous) console.log(`[bridge] ${a.executable} is claimed by ${a.adapterIds.join(", ")}; none is used`);
  }

  /**
   * The adapter for an executable path, or null when none (or more than one) claims it. An agent
   * that wraps a harness under another name (agents.json "adapter") names its adapter instead.
   */
  forExecutable(executable: string, adapterId?: string): InstalledAdapter | null {
    if (adapterId) {
      const named = this.discovery.adapters.find((a) => a.manifest.id === adapterId) ?? null;
      if (!named && !this.#missingNamed.has(adapterId)) this.#missingNamed.add(adapterId), console.log(`[bridge] agents.json names adapter "${adapterId}" for ${executable}, but no such adapter is installed; launching without the Bridge`);
      return named;
    }
    return this.discovery.forExecutable(executable);
  }

  /**
   * The cached probe of executable's adapter. Probed again when the executable file changes
   * (an upgrade). Never throws: a failed probe is reported as not installed.
   */
  probe(executable: string, adapterId?: string): Promise<BridgeProbe> | null {
    const adapter = this.forExecutable(executable, adapterId);
    if (!adapter) return null;
    let stamp = "";
    try { const st = fs.statSync(fs.realpathSync(executable)); stamp = `${st.ino}:${st.mtimeMs}:${st.size}`; } catch { /* probe reports it */ }
    const key = `${adapter.manifest.id}\0${executable}`;
    const cached = this.#probes.get(key);
    if (cached && cached.stamp === stamp) return cached.result;
    const base = { adapter: adapter.manifest.id, revision: adapter.manifest.revision };
    const result = probe(adapter, { executable }, { env: this.#env() })
      .then((r): BridgeProbe => ({ ...base, installed: r.installed, ...(r.version && { version: r.version }), capabilities: r.capabilities, ...(r.reasons?.length && { reasons: r.reasons }) }))
      .catch((e: unknown): BridgeProbe => ({ ...base, installed: false, capabilities: [], reasons: [{ capability: "launch", message: e instanceof Error ? e.message : String(e) }] }));
    this.#probes.set(key, { stamp, result });
    return result;
  }
}
