import fs from "node:fs";
import path from "node:path";
import type { Conversation } from "./titles.js";

/**
 * Conversations the operator can reopen from the New session dialog. One is saved once a turn
 * has run in it, so a session that was opened and closed, or that went straight to another
 * conversation, never appears. Machine-local, like the conversations themselves.
 *
 * Names live in ConversationTitles. This holds what a relaunch needs beside one: the agent
 * and the directory.
 */
export type SavedSession = {
  conversationId: string;
  harness: string;
  profile: string;
  agent: string;
  cwd: string;
  /** The label the session was launched with, if it had one. */
  label?: string;
  /** The harness's own title, shown when the operator has not named the conversation. */
  title?: string;
  lastUsedAt: number;
};

/** Unnamed conversations kept, newest first. Named ones are all kept. */
export const MAX_UNNAMED = 50;

const keyOf = (c: { harness: string; id: string }): string => JSON.stringify([c.harness, c.id]);

export class SavedSessions {
  #entries: Map<string, SavedSession> | null = null;
  constructor(private readonly file: string, private readonly nameOf: (c: Conversation) => string | undefined) {}

  #load(): Map<string, SavedSession> {
    if (this.#entries) return this.#entries;
    this.#entries = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as { version: 1; sessions: SavedSession[] };
      for (const s of raw.sessions)
        if (typeof s?.conversationId === "string" && typeof s.harness === "string" && typeof s.agent === "string" && typeof s.cwd === "string")
          this.#entries.set(keyOf({ harness: s.harness, id: s.conversationId }), s);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.log(`[saved-sessions] ignoring unreadable ${this.file}: ${(err as Error).message}`);
    }
    return this.#entries;
  }

  has(c: Conversation): boolean { return this.#load().has(keyOf(c)); }

  save(c: Conversation, from: { agent: string; cwd: string; label?: string; title?: string | null }, now = Date.now()): void {
    const entries = this.#load();
    entries.set(keyOf(c), {
      conversationId: c.id, harness: c.harness, profile: c.profile, agent: from.agent, cwd: from.cwd,
      ...(from.label && { label: from.label }), ...(from.title && { title: from.title.slice(0, 500) }), lastUsedAt: now,
    });
    const unnamed = this.list().filter((s) => !s.name);
    for (const s of unnamed.slice(MAX_UNNAMED)) entries.delete(keyOf({ harness: s.harness, id: s.conversationId }));
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, sessions: [...entries.values()] }, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** Newest first. `name` is the operator's name for it, or the label it was launched with. */
  list(): (SavedSession & { name: string | null })[] {
    return [...this.#load().values()]
      .map((s) => ({ ...s, name: this.nameOf({ harness: s.harness, profile: s.profile, id: s.conversationId }) ?? s.label ?? null }))
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }
}
