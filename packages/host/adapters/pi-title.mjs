// Pi extension: record which session this PTY is now showing, after startup, /new,
// /resume and /fork (session_start fires only once a switch has succeeded, so a
// cancelled picker reports nothing). Cosmetic: failures are silent.
import fs from "node:fs";

export default function (pi) {
  const file = process.env.SWITCHBOARD_TITLE_FILE;
  if (!file) return;
  pi.on("session_start", (event, ctx) => {
    try {
      const id = ctx.sessionManager.getSessionId();
      if (typeof id !== "string" || !id) return;
      const record = {
        harness: "pi",
        id,
        source: typeof event?.reason === "string" ? event.reason : "",
        // --agent-dir and PI_CODING_AGENT_DIR choose the account and session store.
        profile: process.env.PI_CODING_AGENT_DIR ?? "",
        at: Date.now(),
      };
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch { /* a missed report leaves the title as it was */ }
  });
}
