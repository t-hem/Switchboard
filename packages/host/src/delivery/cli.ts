// Delivery check CLI.
//   node dist/delivery/cli.js              list each gated agent's delivery status
//   node dist/delivery/cli.js <agent>...   run the check for those agents and record it
//   node dist/delivery/cli.js --unverified run it for every agent that is not verified
//   add --stall to check instead that a failed model turn is reported as a stall (not recorded)
// Exit status is non-zero when any requested check fails.
import { configDir, loadHostConfig } from "../config.js";
import { AgentRegistry } from "../registry.js";
import { promptHarness } from "../tasks/prompt.js";
import { runDeliveryCheck } from "./check.js";
import { DeliveryVersions } from "./versions.js";

const { config } = loadHostConfig();
const registry = AgentRegistry.load(config);
const versions = DeliveryVersions.in(configDir());

function status(agent: string) {
  const def = registry.resolved(agent);
  const executable = registry.executablePath(agent);
  if (!def || !executable) return undefined;
  const s = versions.forAgent(promptHarness(def.cmd, def.args), executable);
  return s && { ...s, executable };
}

const stall = process.argv.includes("--stall");
const args = process.argv.slice(2).filter((a) => a !== "--stall");
const gated = registry.list().filter((a) => a.available).map((a) => a.name).filter((name) => status(name));
if (args.length === 0) {
  for (const name of gated) {
    const s = status(name)!;
    console.log(`${name.padEnd(12)} ${s.adapter.padEnd(10)} ${(s.version ?? "?").padEnd(10)} ${s.status.padEnd(10)} verified: ${s.verifiedVersions.join(", ")}`);
  }
  process.exit(0);
}
const targets = args.includes("--unverified") ? gated.filter((n) => status(n)!.status !== "verified") : args;
let failed = false;
for (const agent of targets) {
  const s = status(agent);
  if (!s) { console.log(`SKIP ${agent}: not installed or no version-gated delivery adapter`); failed = true; continue; }
  console.log(`checking ${stall ? "stall reporting of " : ""}${agent} ${s.version} against ${s.adapter} ...`);
  const result = await runDeliveryCheck({ adapter: s.adapter, executable: s.executable, agentEnv: registry.env, versions, stall });
  console.log(`${result.passed ? "PASS" : "FAIL"} ${agent} ${result.version} ${result.adapter}: ${result.detail}`);
  if (!result.passed) {
    failed = true;
    if (result.screen) console.log(result.screen.split("\n").filter((l) => l.trim()).slice(-20).join("\n"));
  }
}
process.exit(failed ? 1 : 0);
