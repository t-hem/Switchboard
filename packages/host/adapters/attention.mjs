// The prompts a harness is holding open for the operator, reported to Switchboard.
// The file at SWITCHBOARD_ATTENTION_FILE maps one key per open prompt to its kind
// ("approval" or "question") and start time; it is removed once none is open.
// Cosmetic: every failure leaves the list as it was.
import fs from "node:fs";

const file = process.env.SWITCHBOARD_ATTENTION_FILE;

function read() {
  try { const raw = JSON.parse(fs.readFileSync(file, "utf8")); return raw && typeof raw === "object" ? raw : {}; }
  catch { return {}; }
}

function write(open) {
  try {
    if (!Object.keys(open).length) return void fs.rmSync(file, { force: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(open), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* the indicator is cosmetic */ }
}

/** A process that sees every prompt open and close keeps the list itself. */
export function attentionTracker() {
  const open = {};
  return {
    open(key, kind) { if (!file) return; open[key] = { kind, at: Date.now() }; write(open); },
    close(key) { if (!file || !(key in open)) return; delete open[key]; write(open); },
    closeWhere(test) {
      if (!file) return;
      const keys = Object.keys(open).filter((k) => test(k));
      for (const k of keys) delete open[k];
      if (keys.length) write(open);
    },
  };
}

/** A short-lived hook changes the list on disk. */
export function updateAttention(change) {
  if (!file) return;
  const open = read();
  const before = JSON.stringify(open);
  change(open);
  if (JSON.stringify(open) !== before) write(open);
}
