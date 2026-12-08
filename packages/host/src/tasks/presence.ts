import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Session } from "../types.js";
import { object } from "./launch-request.js";
import { transaction } from "./workflow.js";

export function parsePresence(value: unknown) {
  if (value === undefined) return;
  if (
    !object(value) ||
    typeof value.url !== "string" ||
    typeof value.token !== "string" ||
    !value.token.trim()
  )
    throw Error("Invalid agentDiscordPresence configuration");
  const url = new URL(value.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
    throw Error("Invalid agentDiscordPresence URL");
  return { url: url.href, token: value.token };
}

// Each session has one registration and, after verified termination, one disconnect.
// The receiver deduplicates eventId if it committed a POST whose reply was lost.
export class ManagedPresence {
  private db: DatabaseSync;
  private destination: string;
  private active?: Promise<void>;
  private timer?: NodeJS.Timeout;
  constructor(
    file: string,
    private endpoint: { url: string; token: string } | undefined,
    private host: string,
  ) {
    this.destination = createHash("sha256")
      .update(endpoint?.url ?? "")
      .digest("hex");
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS managed_exits(attempt TEXT PRIMARY KEY,session TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS presence_events(destination TEXT, session TEXT, event TEXT, payload TEXT NOT NULL,
        delivered INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0, PRIMARY KEY(destination,session,event));`);
  }
  observe(session: Session) {
    if (!session.managed || !session.idempotencyKey) return;
    if (session.status === "exited")
      this.db
        .prepare("INSERT OR IGNORE INTO managed_exits VALUES(?,?)")
        .run(session.idempotencyKey, session.id);
    if (!this.endpoint) return;
    const event = session.status === "running" ? "register" : "disconnect";
    if (event === "register" && (session.recovery || !session.pid)) return;
    if (
      event === "disconnect" &&
      !this.db
        .prepare("SELECT 1 FROM presence_events WHERE destination=? AND session=? AND event='register'")
        .get(this.destination, session.id)
    )
      return;
    const payload = {
      event,
      eventId: randomUUID(),
      at: Date.now(),
      host: this.host,
      sessionId: session.id,
      attemptId: session.idempotencyKey,
      agent: session.agent,
      ...session.managed,
    };
    this.db
      .prepare("INSERT OR IGNORE INTO presence_events(destination,session,event,payload) VALUES(?,?,?,?)")
      .run(this.destination, session.id, event, JSON.stringify(payload));
  }
  exit(attempt: string) {
    const row = this.db.prepare("SELECT session FROM managed_exits WHERE attempt=?").get(attempt);
    return row && { id: row.session, idempotencyKey: attempt, status: "exited" };
  }
  start() {
    if (!this.endpoint) return;
    this.timer = setInterval(
      () => void this.tick().catch(() => console.error("Managed presence delivery failed")),
      1000,
    ).unref();
  }
  tick() {
    this.active ??= this.send().finally(() => {
      this.active = undefined;
    });
    return this.active;
  }
  private async send() {
    const endpoint = this.endpoint;
    if (!endpoint) return;
    const rows = transaction(this.db, () => {
      const ready = this.db
        .prepare(
          `SELECT rowid AS seq,payload,attempts FROM presence_events e WHERE destination=? AND delivered=0 AND due<=?
        AND NOT EXISTS(SELECT 1 FROM presence_events prior WHERE prior.destination=e.destination AND prior.session=e.session AND prior.rowid<e.rowid AND prior.delivered=0)
        ORDER BY rowid LIMIT 8`,
        )
        .all(this.destination, Date.now());
      for (const row of ready)
        this.db
          .prepare("UPDATE presence_events SET attempts=attempts+1,due=? WHERE rowid=?")
          .run(Date.now() + 6000 + Math.min(300000, 1000 * 2 ** Math.min(Number(row.attempts), 9)), row.seq!);
      return ready;
    });
    await Promise.all(
      rows.map(async (row) => {
        try {
          const res = await fetch(endpoint.url, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(5000),
            headers: { authorization: "Bearer " + endpoint.token, "content-type": "application/json" },
            body: String(row.payload),
          });
          if (res.ok) this.db.prepare("UPDATE presence_events SET delivered=1 WHERE rowid=?").run(row.seq!);
          await res.body?.cancel();
        } catch {
          /* Retry the same event after its durable backoff. */
        }
      }),
    );
  }
  async close() {
    clearInterval(this.timer);
    await this.active;
    this.db.close();
  }
}
