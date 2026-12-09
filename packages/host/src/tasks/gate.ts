import { redactHeaders } from "./launch-request.js";
import type { DatabaseSync } from "node:sqlite";
import type { TaskRequest } from "./intake.js";
import { evaluateJev, jevRequest } from "./jev.js";

export type GatePolicy = { concurrency: number; cooldownMs: number; deadlineMs: number; threshold: number };
export const defaultPolicy: GatePolicy = { concurrency: 1, cooldownMs: 30000, deadlineMs: 300000, threshold: 0.8 };

export class LaunchGate {
  private pending = new Map<string, Promise<void>>();
  constructor(private db: DatabaseSync, private key?: string, private policy = defaultPolicy, private send = fetch) {
    db.exec(`CREATE TABLE IF NOT EXISTS gate_config (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL);
      INSERT OR IGNORE INTO gate_config VALUES(1,0);
      CREATE TABLE IF NOT EXISTS intake_history (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, source TEXT, task TEXT, request TEXT,
        http_status INTEGER NOT NULL, reply TEXT, reason TEXT NOT NULL, jev_request TEXT, jev_response TEXT
      );
      CREATE INDEX IF NOT EXISTS history_task ON intake_history(task);
      CREATE TABLE IF NOT EXISTS launch_slots(task TEXT PRIMARY KEY, source TEXT NOT NULL, started INTEGER NOT NULL, expires INTEGER NOT NULL);`);
  }

  expireReservations() {
    const now = Date.now();
    if (!this.db.prepare("SELECT 1 FROM launch_slots WHERE expires BETWEEN 1 AND ? LIMIT 1").get(now)) return;
    this.db.exec("SAVEPOINT expire_gate");
    try {
      this.db.prepare(`INSERT INTO task_events(task_id,at,kind)
        SELECT task,?,'Launch deadline expired' FROM launch_slots WHERE expires BETWEEN 1 AND ?`).run(now, now);
      this.db.prepare(`UPDATE intake_history SET reason=reason || ' · Launch deadline expired'
        WHERE task IN (SELECT task FROM launch_slots WHERE expires BETWEEN 1 AND ?)
        AND id IN (SELECT min(id) FROM intake_history WHERE task IS NOT NULL GROUP BY task)`).run(now);
      this.db.prepare(`UPDATE tasks SET status='failed' WHERE id IN
        (SELECT task FROM launch_slots WHERE expires BETWEEN 1 AND ?)`).run(now);
      this.db.prepare("UPDATE launch_slots SET expires=0 WHERE expires BETWEEN 1 AND ?").run(now);
      this.db.exec("RELEASE expire_gate");
    } catch (error) { this.db.exec("ROLLBACK TO expire_gate; RELEASE expire_gate"); throw error; }
  }

  retryAfterSeconds(source:string) {
    const now = Date.now();
    const row = this.db.prepare(`SELECT max(started) AS lastStart,
      count(*) FILTER (WHERE expires=-1 OR expires>?) AS occupied
      FROM launch_slots WHERE source=?`).get(now,source)!;
    const cooldown = Number(row.lastStart) + this.policy.cooldownMs - now;
    // An active PTY has no scheduled finish. Offer a bounded polling interval.
    const capacityDelay = Number(row.occupied) >= this.policy.concurrency ? 5000 : 0;
    return Math.max(1, Math.ceil(Math.max(cooldown,capacityDelay)/1000));
  }

  enabled() { return this.db.prepare("SELECT enabled FROM gate_config").get()?.enabled === 1; }
  setEnabled(enabled: boolean) {
    this.db.prepare("UPDATE gate_config SET enabled=?").run(Number(enabled));
  }
  list() {
    this.expireReservations();
    return this.db.prepare("SELECT id,at,source,task,http_status,reason FROM intake_history ORDER BY id DESC LIMIT 200").all();
  }
  detail(id: number) {
    this.expireReservations();
    const row = this.db.prepare("SELECT * FROM intake_history WHERE id=?").get(id);
    if (!row) return null;
    for (const key of ["request","reply","jev_request","jev_response"]) {
      if (typeof row[key] === "string") row[key] = JSON.parse(row[key]);
    }
    return row;
  }

  record(source: string, task: string | null, body: unknown, status: number, reply: unknown, reason: string) {
    const info = this.db.prepare(`INSERT INTO intake_history(at,source,task,request,http_status,reply,reason)
      VALUES(?,?,?,?,?,?,?)`).run(Date.now(), source || null, task, JSON.stringify(redactHeaders(body ?? null)), status, JSON.stringify(reply), reason);
    return Number(info.lastInsertRowid);
  }

  check(id: number, source: string, task: string, body: TaskRequest) {
    const work = this.evaluate(id, source, task, body).catch(error => {
      this.finish(id, task, false, "Gate error: " + String(error), null);
    });
    this.pending.set(task,work);
    void work.then(() => this.pending.delete(task), () => this.pending.delete(task));
  }
  async wait(task:string) { await this.pending.get(task); }
  async drain() { await Promise.allSettled(this.pending.values()); }

  private finish(id: number, task: string, allowed: boolean, reason: string, response: unknown, status = 503) {
    this.db.exec("SAVEPOINT finish_gate");
    try {
      if (this.db.prepare("SELECT status FROM tasks WHERE id=?").get(task)?.status === "cancelled") { this.db.exec("RELEASE finish_gate"); return; }
      if (!allowed) this.db.prepare("UPDATE launch_slots SET expires=0 WHERE task=?").run(task);
      this.db.prepare("UPDATE tasks SET status=? WHERE id=?").run(allowed ? "ready" : "failed", task);
      this.db.prepare("UPDATE intake_history SET reason=?, jev_response=?,http_status=? WHERE id=?").run(reason, JSON.stringify(response), allowed ? 0 : status, id);
      this.db.prepare("INSERT INTO task_events VALUES(?,?,?)").run(task, Date.now(), reason);
      this.db.exec("RELEASE finish_gate");
    } catch (error) { this.db.exec("ROLLBACK TO finish_gate; RELEASE finish_gate"); throw error; }
  }

  private async evaluate(id: number, source: string, task: string, body: TaskRequest) {
    const now = Date.now();
    const p = this.policy;
    this.expireReservations();
    this.db.exec("BEGIN IMMEDIATE");
    let block = "";
    try {
      const count = this.db.prepare("SELECT count(*) AS n FROM launch_slots WHERE source=? AND (expires=-1 OR expires>?)").get(source, now);
      const last = this.db.prepare("SELECT max(started) AS at FROM launch_slots WHERE source=?").get(source);
      if (Number(count?.n) >= p.concurrency) block = "Application concurrency limit reached";
      else if (last?.at != null && now - Number(last.at) < p.cooldownMs) block = "Application cooldown is active";
      if (!block) this.db.prepare("INSERT INTO launch_slots VALUES(?,?,?,?)").run(task, source, now, now + p.deadlineMs);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    if (block) return this.finish(id, task, false, block, null, 429);
    if (!this.enabled()) return this.finish(id, task, true, "Local checks passed; JEV off", null);
    const recent = this.db.prepare(`SELECT substr(json_extract(request,'$.instructions'),1,512) AS instructions,status
      FROM tasks WHERE source=? AND id<>? ORDER BY created_at DESC LIMIT 8`).all(source, task);
    const request = jevRequest(body, recent);
    this.db.prepare("UPDATE intake_history SET reason=?, jev_request=? WHERE id=?").run("Waiting for JEV", JSON.stringify(request), id);
    const verdict = await evaluateJev(request, this.key, p.threshold, this.send);
    if (Date.now() >= now + p.deadlineMs) return this.finish(id, task, false, "Launch deadline expired", verdict.response);
    this.finish(id, task, verdict.allowed, verdict.reason, verdict.response, verdict.status);
  }
}
