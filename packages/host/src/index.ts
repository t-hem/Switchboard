import { ManagedExits } from "./tasks/managed-exits.js";
import { createRequire } from "node:module";
import path from "node:path";

import { configDir, loadHostConfig } from "./config.js";
import { startEventLoopLagMonitor } from "./latency.js";
import { SessionLedger } from "./ledger.js";
import { ClaimRegistry } from "./claim.js";
import { AgentRegistry } from "./registry.js";
import { buildServer } from "./server.js";
import { BridgeAdapters } from "./bridge/adapters.js";
import { DeliveryCheckRunner } from "./delivery/runner.js";
import { DeliveryVersions } from "./delivery/versions.js";
import { SessionManager } from "./sessions.js";
import { KeepActive } from "./persistence.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

async function main(): Promise<void> {
  const { config, created } = loadHostConfig();
  const registry = AgentRegistry.load(config);
  const ledger = SessionLedger.loadAndReconcile();
  // Reuse the deployed database filename so older exit records remain available.
  const exits = config.sessionBackend === "tmux" ? new ManagedExits(path.join(configDir(),"presence.sqlite")) : undefined;
  const sessions = new SessionManager(config, registry, ledger, undefined, exits && (session => exits.record(session)));
  sessions.sweepTitleObservers();
  const claims = new ClaimRegistry();

  // Delivery checks run harnesses in a private tmux server, as managed launches do.
  const deliveryVersions = DeliveryVersions.in(configDir());
  const deliveryChecks = config.sessionBackend === "tmux" ? new DeliveryCheckRunner(registry, deliveryVersions) : undefined;
  // Harness Bridge: opt-in per machine (host.json "bridge": {"enabled": true}) while it lands.
  const bridge = config.bridge?.enabled ? new BridgeAdapters(() => registry.env, config.bridge.adapterRoots ?? []) : undefined;
  if (bridge) console.log(`[bridge] adapters: ${bridge.discovery.adapters.map((a) => a.manifest.id).join(", ") || "none"}`);
  if (bridge) sessions.useBridge(bridge);
  const keep = bridge ? new KeepActive(path.join(configDir(), "keep-active.json"), sessions, (agent) => registry.availability[agent] === true) : undefined;
  const app = await buildServer({
    hostConfig: config,
    registry,
    ...(bridge && { bridge }),
    ...(keep && { keep }),
    sessions,
    ledger,
    claims,
    exits,
    version: pkg.version,
    deliveryVersions,
    deliveryChecks,
  });

  if (exits) app.addHook("onClose", async () => exits.close());
  await app.listen({ port: config.port, host: "0.0.0.0" });
  // Report harness versions that fall off the verified list, now and after updates.
  if (deliveryChecks) {
    deliveryChecks.watch();
    setInterval(() => deliveryChecks.watch(), 10 * 60_000).unref();
  }

  // Typing-stall diagnostics: one stdout line whenever the main thread is
  // blocked long enough for every client to feel it. See src/latency.ts.
  startEventLoopLagMonitor();

  console.log(`switchboard-host ${pkg.version} — ${config.hostLabel} (${process.platform})`);
  console.log(`listening on http://0.0.0.0:${config.port}`);
  keep?.start();
  console.log(`config: ${path.join(configDir(), "host.json")}`);
  if (created) {
    console.log("");
    console.log(`  generated token: ${config.token}`);
    console.log("  (shown once — it is also stored in host.json)");
    console.log("");
  }

  const agents = registry.list();
  const available = agents.filter((a) => a.available).map((a) => a.name);
  const missing = agents.filter((a) => !a.available).map((a) => a.name);
  console.log(`agents available: ${available.join(", ") || "(none)"}`);
  if (missing.length > 0) console.log(`agents not installed: ${missing.join(", ")}`);

  const orphans = ledger.orphans;
  if (orphans.length > 0) {
    console.log("");
    console.log(`${orphans.length} orphaned session(s) survived a previous run:`);
    for (const o of orphans) console.log(`  ${o.id}  pid ${o.pid}  ${o.agent}  ${o.cwd}`);
    console.log("Nothing was killed. Use the client, or POST /orphans/kill, to clean up.");
    console.log("");
  }

  // Direct sessions terminate; persistent sessions release only their attachments.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} — shutting down (${config.sessionBackend ?? "direct"} backend, ${sessions.count} sessions)`);
    // Await the kills: exiting early would skip the SIGKILL escalation and strand the
    // very processes this is meant to clean up, with their ledger entries already gone.
    void (async () => {
      keep?.stop();
      await sessions.shutdown();
      await app.close();
      console.log("shutdown complete");
      process.exit(0);
    })();
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => shutdown(signal));
  }

  // A pty dying unexpectedly must never take the daemon down (spec §8).
  process.on("uncaughtException", (err) => console.error("[uncaught]", err));
  process.on("unhandledRejection", (err) => console.error("[unhandled]", err));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
