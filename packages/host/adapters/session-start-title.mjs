// SessionStart hook: record which conversation this PTY is now showing.
// Usage: node session-start-title.mjs <claude|codex>. Only Claude is bound today; the
// codex form is kept for the investigation in FOLLOW-UP-DELIVERY.md. Codex trusts a hook
// by its exact definition, so the command line stays fixed and everything per-PTY
// arrives through the environment. It must print nothing: both harnesses add
// SessionStart stdout to the model context.
import fs from "node:fs";

const harness = process.argv[2];
const profileVar = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" }[harness];
const file = process.env.SWITCHBOARD_TITLE_FILE;
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const event = JSON.parse(input);
    if (!file || !profileVar || event.agent_id || typeof event.session_id !== "string") return;
    const record = {
      harness,
      id: event.session_id,
      source: typeof event.source === "string" ? event.source : "",
      // The launcher may choose the account; the hook sees the environment it chose.
      profile: process.env[profileVar] ?? "",
      at: Date.now(),
    };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* cosmetic: a missed report leaves the title as it was */ }
});
