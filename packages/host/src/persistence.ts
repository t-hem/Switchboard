// Keep-active conversations (Harness Bridge S6). The catalog records which conversations this
// host keeps running; the reconciler restores any that has no running session, follows a kept
// session to its new conversation after /clear or compaction, and reports per-entry state for
// Relay's UI. Machine-local and never synced: it names local paths and local sessions.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Session } from "./types.js";

export type KeepState = "running" | "restoring" | "waiting" | "failed";

export interface KeepEntry {
  conversationId: string;
  harness: string;
  agent: string;
  cwd: string;
  label?: string;
  state: KeepState;
  detail?: string;
  sessionId?: string;
}

interface Stored extends KeepEntry {
  failures: number;
  nextAttempt: number;
  /** When the current restore launched, to bound how long `restoring` may last. */
  launchedAt?: number;
}

export interface KeepSessions {
  list(): Session[];
  createSession(opts: { agent: string; cwd: string; label?: string; idempotencyKey?: string; resume?: { conversationId: string } }): Promise<Session>;
}

const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const MAX_FAILURES = 5;
const RESTORE_TIMEOUT_MS = 120_000;
const backoff = (failures: number) => Math.min(600_000, 15_000 * 2 ** Math.max(0, failures - 1));

export class KeepInputError extends Error {}

export type RestartResult = { conversationId: string; label?: string; sessionId?: string; result: "restarting" | "retrying" | "failed"; detail?: string };

export function parseKeep(conversationId: string, body: unknown): Pick<KeepEntry, "conversationId" | "harness" | "agent" | "cwd" | "label"> {
  const b = body as Record<string, unknown> | null;
  if (!CONVERSATION_ID.test(conversationId)) throw new KeepInputError("Malformed conversationId");
  if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((k) => !["harness", "agent", "cwd", "label"].includes(k))
    || typeof b.harness !== "string" || !/^[a-z0-9-]{1,64}$/.test(b.harness)
    || typeof b.agent !== "string" || !b.agent || b.agent.length > 128
    || typeof b.cwd !== "string" || !path.isAbsolute(b.cwd) || b.cwd.length > 4096
    || (b.label !== undefined && b.label !== null && (typeof b.label !== "string" || b.label.length > 200)))
    throw new KeepInputError("Expected { harness, agent, cwd (absolute), label? }");
  // Session conversations key Claude Code as "claude" (the pre-Bridge name); accept the adapter id too.
  const harness = b.harness === "claude-code" ? "claude" : b.harness;
  return { conversationId, harness, agent: b.agent, cwd: b.cwd, ...(typeof b.label === "string" && b.label.trim() && { label: b.label.trim() }) };
}

export class KeepActive {
  readonly #file: string;
  readonly #sessions: KeepSessions;
  readonly #available: (agent: string) => boolean;
  #entries = new Map<string, Stored>();
  #inflight = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<void> | undefined;

  constructor(file: string, sessions: KeepSessions, available: (agent: string) => boolean) {
    this.#file = file;
    this.#sessions = sessions;
    this.#available = available;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Stored[];
      for (const e of raw) if (e && typeof e.conversationId === "string") this.#entries.set(e.conversationId, { ...e, nextAttempt: 0 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.log(`[keep-active] ignoring unreadable ${file}: ${(e as Error).message}`);
    }
  }

  list(): KeepEntry[] {
    return [...this.#entries.values()].map(({ failures: _f, nextAttempt: _n, launchedAt: _l, ...e }) => e);
  }

  get(conversationId: string): KeepEntry | undefined {
    return this.list().find((e) => e.conversationId === conversationId);
  }

  /** Idempotent: an unchanged entry keeps its state; a changed one is re-reconciled at once. */
  put(input: ReturnType<typeof parseKeep>): KeepEntry {
    const old = this.#entries.get(input.conversationId);
    const same = old && old.harness === input.harness && old.agent === input.agent && old.cwd === input.cwd && old.label === input.label;
    if (!same || old.state === "failed") {
      // A repeated PUT also retries an entry that gave up.
      this.#entries.set(input.conversationId, { ...input, state: old && old.state !== "failed" ? old.state : "waiting", ...(old?.sessionId && { sessionId: old.sessionId }),
        ...(!old && { detail: "Queued" }), failures: 0, nextAttempt: 0 });
      this.#save();
      this.kick();
    }
    return this.get(input.conversationId)!;
  }

  /** Stops keeping the conversation active. A running session is left alone. */
  delete(conversationId: string): boolean {
    const had = this.#entries.delete(conversationId);
    if (had) this.#save();
    return had;
  }

  /**
   * Restart every kept conversation: end its running session (awaiting the exit) and resume it
   * at once in a new one, which picks up new adapter code or configuration. An entry with no
   * running session is retried now, as a PUT would. An end that cannot be confirmed leaves the
   * entry as it was and is reported as failed.
   */
  async restart(end: (sessionId: string) => Promise<void>): Promise<RestartResult[]> {
    const running = this.#sessions.list().filter((s) => s.status === "running");
    const results = await Promise.all([...this.#entries.values()].map(async (e): Promise<RestartResult> => {
      const id = e.conversationId;
      const base = { conversationId: id, ...(e.label && { label: e.label }) };
      if (this.#inflight.has(id)) return { ...base, result: "failed", detail: "A restore is already in progress" };
      const live = running.find((s) => s.conversation?.harness === e.harness && s.conversation.id === id);
      if (!live) {
        this.#set(e, { state: "waiting", detail: "Restarting", failures: 0, nextAttempt: 0, launchedAt: undefined });
        return { ...base, result: "retrying" };
      }
      // In flight while it ends, so a reconcile pass does not schedule its own restore meanwhile.
      this.#inflight.add(id);
      try {
        await end(live.id);
      } catch (err) {
        // It ended on its own between the snapshot and the end: nothing is left to stop, so it is
        // restored like any entry without a running session.
        const gone = (err as { status?: unknown } | null)?.status === 404
          || !this.#sessions.list().some((s) => s.id === live.id && s.status === "running");
        if (!gone) return { ...base, sessionId: live.id, result: "failed", detail: err instanceof Error ? err.message : String(err) };
      } finally {
        this.#inflight.delete(id);
      }
      if (this.#entries.get(id) === e)
        this.#set(e, { state: "waiting", detail: "Restarting", sessionId: undefined, failures: 0, nextAttempt: 0, launchedAt: undefined });
      return { ...base, sessionId: live.id, result: "restarting" };
    }));
    this.#save();
    void this.kick();
    return results;
  }

  start(intervalMs = 5000, delayMs = 20_000): void {
    // The delay lets a restarted daemon recover its sessions and their conversations first.
    this.#timer = setTimeout(() => {
      this.#timer = setInterval(() => this.kick(), intervalMs);
      this.kick();
    }, delayMs);
  }

  stop(): void {
    clearTimeout(this.#timer);
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  kick(): Promise<void> {
    return this.#running ??= this.reconcile().finally(() => { this.#running = undefined; });
  }

  async reconcile(now = Date.now()): Promise<void> {
    const sessions = this.#sessions.list();
    const running = sessions.filter((s) => s.status === "running");
    let changed = false;
    for (const e of [...this.#entries.values()]) {
      if (this.#inflight.has(e.conversationId) || !this.#entries.has(e.conversationId)) continue;
      const before = JSON.stringify(e);
      this.#step(e, sessions, running, now);
      if (JSON.stringify(e) !== before) changed = true;
    }
    if (changed) this.#save();
  }

  #step(e: Stored, sessions: Session[], running: Session[], now: number): void {
    const live = running.find((s) => s.conversation?.harness === e.harness && s.conversation.id === e.conversationId);
    if (live) return this.#set(e, { state: "running", sessionId: live.id, detail: undefined, failures: 0, launchedAt: undefined });

    const own = e.sessionId ? sessions.find((s) => s.id === e.sessionId) : undefined;
    if (own?.status === "running") {
      const conv = own.conversation;
      if (conv && conv.harness === e.harness && conv.id !== e.conversationId) {
        // Follow /clear, compaction or a switch to the session's new conversation.
        this.#entries.delete(e.conversationId);
        if (this.#entries.has(conv.id)) return;
        console.log(`[keep-active] ${e.conversationId} continues as ${conv.id} in ${own.id}`);
        e.conversationId = conv.id;
        this.#entries.set(conv.id, e);
        return this.#set(e, { state: "running", detail: undefined, failures: 0, launchedAt: undefined });
      }
      if (e.state === "restoring" && e.launchedAt && now - e.launchedAt < RESTORE_TIMEOUT_MS) return;
      if (e.state === "restoring") return this.#set(e, { state: "waiting", detail: "The session is running but has not opened the conversation" });
      return;
    }

    if (e.state === "restoring" && e.sessionId) {
      e.failures += 1;
      const code = own?.exitCode ?? null;
      this.#set(e, { detail: `The restored session ${own ? `exited${code === null ? "" : ` (code ${code})`}` : "disappeared"} before opening the conversation`,
        nextAttempt: now + backoff(e.failures), launchedAt: undefined });
    } else if (e.state === "running") {
      // A kept session ended: restore promptly, but never in a tight loop.
      this.#set(e, { detail: "The session ended; restoring", nextAttempt: Math.max(e.nextAttempt, now + 5000) });
    }
    if (e.failures >= MAX_FAILURES) return this.#set(e, { state: "failed" });
    if (!this.#available(e.agent)) return this.#set(e, { state: "waiting", detail: `${e.agent} is not available on this host` });
    if (!fs.existsSync(e.cwd)) return this.#set(e, { state: "waiting", detail: `${e.cwd} does not exist` });
    if (now < e.nextAttempt) return this.#set(e, { state: "waiting" });
    this.#restore(e, now);
  }

  #restore(e: Stored, now: number): void {
    const id = e.conversationId;
    this.#inflight.add(id);
    this.#set(e, { state: "restoring", detail: "Starting", launchedAt: now });
    // One key per attempt: a retried request is idempotent, a new attempt is not deduplicated.
    const key = "keep-" + createHash("sha256").update(id).digest("hex").slice(0, 24) + "-" + e.failures + "-" + now;
    this.#sessions.createSession({ agent: e.agent, cwd: e.cwd, idempotencyKey: key, resume: { conversationId: id }, ...(e.label && { label: e.label }) })
      .then((s) => { if (this.#entries.get(id) === e) this.#set(e, { sessionId: s.id, detail: "Waiting for the harness to open the conversation" }); })
      .catch((err: Error) => {
        if (this.#entries.get(id) !== e) return;
        e.failures += 1;
        this.#set(e, { state: e.failures >= MAX_FAILURES ? "failed" : "waiting", detail: err.message, nextAttempt: Date.now() + backoff(e.failures), launchedAt: undefined });
      })
      .finally(() => { this.#inflight.delete(id); this.#save(); });
  }

  #set(e: Stored, patch: Partial<Stored>): void {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete (e as unknown as Record<string, unknown>)[k];
      else (e as unknown as Record<string, unknown>)[k] = v;
    }
  }

  #save(): void {
    const tmp = this.#file + ".tmp";
    fs.mkdirSync(path.dirname(this.#file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify([...this.#entries.values()], null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.#file);
  }
}
