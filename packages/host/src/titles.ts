import fs from "node:fs";
import path from "node:path";

import { adapterFile } from "./tasks/adapters.js";

/**
 * Operator titles that follow a harness conversation rather than a PTY.
 *
 * A user title lives on the PTY record, so reattaching keeps it. Resuming the same
 * conversation in a new terminal (or `/clear` and `/resume` inside one) needs a second
 * identity: the harness's own conversation ID. A harness hook reports that ID into a
 * private per-PTY file; the daemon reads it when sessions are read and swaps the
 * displayed user title for the one saved against the new conversation, if any.
 *
 * The map is machine-local (it sits beside host.json, never in agents.json) and is
 * cosmetic: every failure here degrades to "no saved title".
 */

export type Conversation = { harness: "claude"; profile: string; id: string };

const MAX_ID = 200;
const MAX_PROFILE = 1024;
const MAX_TITLE = 500;

/**
 * Claude Code, invoked directly or through a `claude-<name>` launcher that sets its own
 * profile (e.g. CLAUDE_CONFIG_DIR) and execs `claude`. Only these accept `--settings`.
 */
export function titleHarness(executable: string): Conversation["harness"] | undefined {
  // win32.basename splits on both separators, so a Windows path is read correctly anywhere.
  const name = path.win32.basename(executable).replace(/\.(cmd|exe|bat)$/i, "");
  return /^claude(-[A-Za-z0-9_-]+)?$/.test(name) ? "claude" : undefined;
}

export function conversationKey(c: Conversation): string {
  return JSON.stringify([c.harness, c.profile, c.id]);
}

/** The SessionStart hook a Claude launch carries. Node runs it, so it needs no shell. */
export function claudeTitleHook() {
  return { type: "command", command: process.execPath, args: [adapterFile("claude-title.mjs")], timeout: 10 };
}

/** Where a PTY's hook reports its current conversation. Derived, so it survives restart. */
export function observerFile(dir: string, sessionId: string): string {
  return path.join(dir, "conversations", sessionId + ".json");
}

export function prepareObserver(dir: string, sessionId: string): string {
  const file = observerFile(dir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.rmSync(file, { force: true });
  return file;
}

/** Parse what the hook wrote. Anything malformed is treated as no observation. */
export function readObservation(file: string): (Conversation & { source: string }) | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    const { id, profile, source } = raw as Record<string, unknown>;
    if (typeof id !== "string" || !id || id.length > MAX_ID) return null;
    if (typeof profile !== "string" || profile.length > MAX_PROFILE) return null;
    return { harness: "claude", id, profile, source: typeof source === "string" ? source : "" };
  } catch {
    return null;
  }
}

type StoreFile = { version: 1; titles: Record<string, { title: string; updatedAt: number }> };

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
