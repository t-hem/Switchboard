import {TaskOperator, reportedStatus} from "./operator.js";
import {Deliveries} from "./deliveries.js";
import type { Relation } from "./workflow.js";
import fs from "node:fs";
import { ResultMcp } from "./result-mcp.js";
import { redactHeaders } from "./launch-request.js";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { TaskDispatcher } from "./dispatch.js";
import type { TaskLaunch } from "./routing.js";
import { LaunchGate, type GatePolicy } from "./gate.js";
import { TaskConflict, type DuplicateDetail, type TaskRequest } from "./intake.js";

export class TaskStore {
  private readonly db: DatabaseSync;

  private worker?: TaskDispatcher;
  readonly deliveries:Deliveries;
  readonly operator:TaskOperator;
  readonly mcp: ResultMcp;
  readonly gate: LaunchGate;

  constructor(file: string, key?: string, policy?: GatePolicy, send?: typeof fetch) {
    if (file !== ":memory:") {
      fs.closeSync(fs.openSync(file,"a",0o600));
      fs.chmodSync(file,0o600);
    }
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, request TEXT NOT NULL, retry_key TEXT,
        status TEXT NOT NULL, created_at INTEGER NOT NULL, result TEXT,
        UNIQUE(source, retry_key)
      );
      CREATE TABLE IF NOT EXISTS task_links (
        task TEXT PRIMARY KEY, parent TEXT NOT NULL, attempt TEXT NOT NULL, kind TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_links_parent ON task_links(parent);
      CREATE TABLE IF NOT EXISTS task_events (
        task_id TEXT NOT NULL REFERENCES tasks(id), at INTEGER NOT NULL, kind TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_attempts (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), host TEXT NOT NULL,
        session_id TEXT, created_at INTEGER NOT NULL
      );
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.db.prepare("PRAGMA table_info(tasks)").all().some(column => column.name === "external_id"))
        this.db.exec("ALTER TABLE tasks ADD COLUMN external_id TEXT");
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS tasks_source_external ON tasks(source,external_id) WHERE external_id IS NOT NULL");
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    if (!this.db.prepare("PRAGMA table_info(task_attempts)").all().some(column => column.name === "plan"))
      this.db.exec("ALTER TABLE task_attempts ADD COLUMN plan TEXT");
    // Execution evidence for the v2 view: confirmed closure, or a definitive launch failure.
    const attemptColumns = new Set(this.db.prepare("PRAGMA table_info(task_attempts)").all().map(c => String(c.name)));
    for (const [name, type] of [["ended_at","INTEGER"],["exit_code","INTEGER"],["exit_reason","TEXT"],["error","TEXT"]] as const)
      if (!attemptColumns.has(name)) this.db.exec(`ALTER TABLE task_attempts ADD COLUMN ${name} ${type}`);
    this.mcp = new ResultMcp(this.db, async (source,request,link)=>{
      const accepted = this.accept(source,request,true,link);
      if (accepted.created) {
        const result = await this.finishLaunch(source,accepted.id);
        if (result.status !== 201) throw Object.assign(Error(String(result.body.error)), {taskId:accepted.id});
      }
      return accepted;
    });
    if(!this.db.prepare("PRAGMA table_info(task_stops)").all().some(c=>c.name==="last_sent"))
      this.db.exec("ALTER TABLE task_stops ADD COLUMN last_sent INTEGER NOT NULL DEFAULT 0");
    this.gate = new LaunchGate(this.db, key, policy, send);
    this.deliveries=new Deliveries(this.db);
    this.operator=new TaskOperator(this.db);
    // Preserve the submitted identifiers in request JSON for history. Only a
    // definitive pre-launch failure releases the unique active submission keys.
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS release_failed_keys AFTER UPDATE OF status ON tasks
      WHEN NEW.status='failed' BEGIN UPDATE tasks SET external_id=NULL,retry_key=NULL WHERE id=NEW.id; END;
      UPDATE tasks SET status='failed' WHERE status='held';`);
  }

  recoverIntake() {
    this.db.exec(`BEGIN IMMEDIATE;
      INSERT INTO task_events SELECT id,unixepoch()*1000,'Controller restarted before launch' FROM tasks WHERE status IN ('checking','queued','ready');
      UPDATE intake_history SET reason='Controller restarted before launch'
        WHERE id IN (SELECT min(h.id) FROM intake_history h JOIN tasks t ON t.id=h.task
          WHERE t.status IN ('checking','queued','ready') GROUP BY t.id);
      UPDATE launch_slots SET expires=0 WHERE task IN (SELECT id FROM tasks WHERE status IN ('checking','queued','ready'));
      UPDATE tasks SET status='failed' WHERE status IN ('checking','queued','ready');
      COMMIT;`);
  }

  async finishLaunch(source:string,id:string):Promise<{status:number;body:Record<string,unknown>}> {
    await this.gate.wait(id);
    if (this.worker) await this.worker.launch(id);
    else if (this.db.prepare("UPDATE tasks SET status='failed' WHERE id=? AND status='ready'").run(id).changes) {
      this.db.prepare("UPDATE launch_slots SET expires=0 WHERE task=?").run(id);
      this.db.prepare("INSERT INTO task_events VALUES(?,?,'No launch worker configured')").run(id,Date.now());
    }
    const task = this.db.prepare(`SELECT status,
      (SELECT session_id FROM task_attempts WHERE task_id=t.id ORDER BY rowid DESC LIMIT 1) AS sessionId,
      (SELECT kind FROM task_events WHERE task_id=t.id ORDER BY rowid DESC LIMIT 1) AS reason,
      (SELECT http_status FROM intake_history WHERE task=t.id ORDER BY id LIMIT 1) AS httpStatus
      FROM tasks t WHERE source=? AND id=?`).get(source,id)!;
    const sessionId = task.sessionId;
    const reason = String(task.reason ?? "Launch unavailable");
    const status = sessionId ? 201 : task.status === "reconciling" ? 502
      : Number(task.httpStatus) >= 400 ? Number(task.httpStatus) : 503;
    const body = sessionId ? {id,sessionId} : {
      id, error:reason, reason, outcome:task.status === "reconciling" ? "unknown" : "failed",
      ...(status === 429 && {retryAfterSeconds:this.gate.retryAfterSeconds(source)})
    };
    this.db.prepare("UPDATE intake_history SET http_status=?,reply=? WHERE id=(SELECT min(id) FROM intake_history WHERE task=?)")
      .run(status,JSON.stringify(body),id);
    return {status,body};
  }

  submit(source: string, request: TaskRequest): string {
    return this.accept(source, request, false).id;
  }

  accept(source: string, request: TaskRequest, audit = true, link?:Relation) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (request.id !== undefined || request.deduplication_key !== undefined) {
        const prior = this.db.prepare(`SELECT id,request,external_id FROM tasks
          WHERE source=? AND (external_id=? OR retry_key=?)
          ORDER BY (external_id IS ?) DESC LIMIT 1`)
          .get(source, request.id ?? null, request.deduplication_key ?? null, request.id ?? null);
        if (prior) {
          const session = this.db.prepare(`SELECT session_id FROM task_attempts
            WHERE task_id=? AND session_id IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get(prior.id!);
          const detail: DuplicateDetail = {taskId: String(prior.id),
            externalId: prior.external_id === null ? null : String(prior.external_id),
            sessionId: session ? String(session.session_id) : null};
          const relation=this.db.prepare("SELECT parent,attempt,kind FROM task_links WHERE task=?").get(prior.id!);
          if (relation?.parent !== link?.parent || relation?.attempt !== link?.attempt || relation?.kind !== link?.kind ||
              !isDeepStrictEqual(JSON.parse(String(prior.request)), request))
            throw new TaskConflict("Task ID or deduplication key already used with different content", detail);
          this.db.exec("COMMIT");
          return { id: detail.taskId, created: false as const, detail };
        }
      }
      const id = randomUUID();
      const now = Date.now();
      this.db.prepare("INSERT INTO tasks(id,source,request,retry_key,external_id,status,created_at) VALUES(?,?,?,?,?,'checking',?)")
        .run(id, source, JSON.stringify(request), request.deduplication_key ?? null, request.id ?? null, now);
      this.db.prepare("INSERT INTO task_events(task_id,at,kind) VALUES(?,?,'accepted')").run(id, now);
      if(link) this.db.prepare("INSERT INTO task_links VALUES(?,?,?,?)").run(id,link.parent,link.attempt,link.kind);
      const auditId = audit ? this.gate.record(source, id, request, 0, null, "Checking launch") : undefined;
      this.db.exec("COMMIT");
      if (auditId !== undefined) this.gate.check(auditId, source, id, request);
      return { id, created: true as const };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  receipt(source:string,key:string){
    const row = this.db.prepare(`SELECT id,status AS raw,${reportedStatus("tasks")} AS status FROM tasks WHERE source=? AND coalesce(retry_key,json_extract(request,'$.deduplication_key'))=? ORDER BY rowid DESC LIMIT 1`).get(source,key);
    return row && { id: row.id, status: row.status, execution: this.execution(String(row.id), String(row.raw)) };
  }

  /** The harness error that left a running task's latest attempt idle, if any. */
  stall(id: string) {
    return this.db.prepare(`SELECT s.stop_reason AS stopReason,s.message,s.at FROM attempt_stalls s
      WHERE s.attempt=(SELECT id FROM task_attempts WHERE task_id=? ORDER BY rowid DESC LIMIT 1)`).get(id) ?? null;
  }

  lookup(source: string, id: string) {
    this.gate.expireReservations();
    const row = this.db.prepare(`SELECT *,${reportedStatus("tasks")} AS reported FROM tasks WHERE id=? AND source=?`).get(id, source);
    if (!row) return null;
    return {
      id, source, externalId: row.external_id ?? JSON.parse(String(row.request)).id ?? null, request: redactHeaders(JSON.parse(String(row.request))), status: row.reported, createdAt: row.created_at,
      stall: row.reported === "stalled" ? this.stall(id) : null,
      result: row.result === null ? null : JSON.parse(String(row.result)),
      parent: this.db.prepare("SELECT parent,attempt,kind FROM task_links WHERE task=?").get(id) ?? null,
      relatedTasks: this.db.prepare("SELECT task,kind FROM task_links WHERE parent=? ORDER BY rowid").all(id),
      approvals: this.mcp.approvals.list(id),
      deliveries: this.db.prepare("SELECT id,attempt,session,mode,state,reason FROM deliveries WHERE task=? AND caller=? ORDER BY rowid").all(id,source),
      events: this.db.prepare("SELECT at,kind FROM task_events WHERE task_id=? ORDER BY rowid").all(id),
      attempts: this.db.prepare("SELECT id,host,session_id FROM task_attempts WHERE task_id=? ORDER BY rowid").all(id),
      execution: this.execution(id, String(row.status)),
    };
  }

  /**
   * Execution view v2: what happened to the terminal, independent of the business result.
   * open: the PTY exists. complete: its closure was observed (exit, signal or requested close).
   * error: a definitive launch failure. unknown: unconfirmed until reconciled. pending: not launched.
   */
  execution(id: string, status: string) {
    const a = this.db.prepare("SELECT session_id,ended_at,exit_code,exit_reason,error FROM task_attempts WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(id);
    const view = (state: "pending"|"open"|"complete"|"error"|"unknown", extra: Record<string, unknown> = {}) => ({
      version: 2, id, sessionId: a?.session_id ?? null, status: state, reason: null, exitCode: null, signal: null, endedAt: null, error: null, ...extra });
    if (a?.error) return view("error", { error: JSON.parse(String(a.error)) });
    if (a?.ended_at) return view("complete", { reason: a.exit_reason ?? "exited", exitCode: a.exit_code ?? null, endedAt: new Date(Number(a.ended_at)).toISOString() });
    if (status === "reconciling") return view("unknown");
    // An acknowledged stop means the controller saw the session gone. Rows closed before exits were
    // recorded have no ended_at; they read as a requested close whose time is unknown.
    if (a?.session_id && this.db.prepare("SELECT 1 FROM task_stops WHERE task=? AND acknowledged=1").get(id)) return view("complete", { reason: "requested_close" });
    if (a?.session_id) return view("open");
    if (status === "failed") {
      const last = this.db.prepare("SELECT kind FROM task_events WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(id);
      return view("error", { error: { code: "not_launched", message: String(last?.kind ?? "No launch was possible") } });
    }
    return view(a ? "unknown" : "pending");
  }

  stop(source:string, task:string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.db.prepare("SELECT 1 FROM tasks WHERE source=? AND id=?").get(source,task)) {
        this.db.exec("ROLLBACK"); return false;
      }
      this.db.prepare("UPDATE task_approvals SET decision='cancelled',decided=? WHERE task=? AND decision IS NULL").run(Date.now(),task);
      this.db.prepare("INSERT OR IGNORE INTO task_stops(task) VALUES(?)").run(task);
      if(this.db.prepare("UPDATE tasks SET status='cancelled' WHERE id=? AND status NOT IN ('completed','cancelled')").run(task).changes)
        this.db.prepare("INSERT INTO task_events VALUES(?,?,'Task cancelled')").run(task, Date.now());
      this.db.prepare("UPDATE launch_slots SET expires=0 WHERE task=? AND expires<>-1").run(task);
      this.db.exec("COMMIT");return true;
    } catch(e){this.db.exec("ROLLBACK");throw e;}
  }

  dispatcher(config: TaskLaunch, call?: ConstructorParameters<typeof TaskDispatcher>[3]) {
    return this.worker = new TaskDispatcher(this.db, config, () => this.gate.expireReservations(), call);
  }

  close() { this.db.close(); }
}
