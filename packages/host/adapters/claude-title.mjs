// Claude Code SessionStart hook: record which conversation this PTY is now showing.
// Runs for startup, resume, clear and compact. It must print nothing: SessionStart
// stdout is added to the conversation's context.
import fs from "node:fs";

const file = process.env.SWITCHBOARD_TITLE_FILE;
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const event = JSON.parse(input);
    if (!file || event.agent_id || typeof event.session_id !== "string") return;
    const record = {
      harness: "claude",
      id: event.session_id,
      source: typeof event.source === "string" ? event.source : "",
      // The launcher may choose the account; the hook sees the environment it chose.
      profile: process.env.CLAUDE_CONFIG_DIR ?? "",
      at: Date.now(),
    };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* cosmetic: a missed report leaves the title as it was */ }
});
