import fs from "node:fs";
import path from "node:path";

/**
 * Operator titles that follow a harness conversation rather than a PTY.
 *
 * A user title lives on the PTY record, so reattaching keeps it. Resuming the same
 * conversation in a new terminal (or `/clear` and `/resume` inside one) needs a second
 * identity: the harness's own conversation ID. The session's Bridge binding reports that
 * ID, and the daemon swaps the displayed user title for the one saved against the new
 * conversation, if any.
 *
 * The map is machine-local (it sits beside host.json, never in agents.json) and is
 * cosmetic: every failure here degrades to "no saved title".
 */

export type Conversation = { harness: string; profile: string; id: string };

const MAX_TITLE = 500;

type StoreFile = { version: 1; titles: Record<string, { title: string; updatedAt: number }> };

/**
 * The harness a launcher runs, by name: `codex`, `vibe`, `claude` or `pi`, or a
 * `<harness>-<name>` launcher that picks its own profile and execs the harness. Used to
 * resume a conversation in a plain PTY (no Bridge, or no adapter that can launch the agent).
 */
export function titleHarness(executable: string): Conversation["harness"] | undefined {
  // win32.basename splits on both separators, so a Windows path is read correctly anywhere.
  const name = path.win32.basename(executable).replace(/\.(cmd|exe|bat)$/i, "");
  if (name === "codex" || name === "vibe") return name;
  const match = /^(claude|pi)(-[A-Za-z0-9_-]+)?$/.exec(name);
  return match ? (match[1] as Conversation["harness"]) : undefined;
}

export function conversationKey(c: Conversation): string {
  return JSON.stringify([c.harness, c.profile, c.id]);
}

/** Where the pre-Bridge hooks wrote their reports; only swept now. */
export function observerDir(dir: string): string {
  return path.join(dir, "conversations");
}

/** Durable user titles keyed by harness, profile and native conversation ID. */
export class ConversationTitles {
  #data: StoreFile | null = null;
  constructor(private readonly file: string) {}

  #load(): StoreFile {
    if (this.#data) return this.#data;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as StoreFile;
      if (raw?.version === 1 && typeof raw.titles === "object" && raw.titles !== null) this.#data = raw;
    } catch { /* missing or unreadable: start empty */ }
    return (this.#data ??= { version: 1, titles: {} });
  }

  get(c: Conversation): string | undefined {
    const entry = this.#load().titles[conversationKey(c)];
    return typeof entry?.title === "string" ? entry.title : undefined;
  }

  set(c: Conversation, title: string | null): void {
    const data = this.#load();
    const key = conversationKey(c);
    if (title) data.titles[key] = { title: title.slice(0, MAX_TITLE), updatedAt: Date.now() };
    else delete data.titles[key];
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
