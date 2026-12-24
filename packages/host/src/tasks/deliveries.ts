import { isDeliveryAdapter, deliveryAdapters } from "./adapters.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { object } from "./launch-request.js";
import { transaction, validText } from "./workflow.js";
import type { TaskLaunch } from "./routing.js";

type Target = { task: string; session: string };
const reject = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const view = "id,task,attempt,session,mode,state,reason,created";
const adaptersSql = deliveryAdapters.map(name=>`'${name}'`).join(",");
const closed = "('completed','cancelled','failed','held','awaiting_result')";
export class Deliveries {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS deliveries(
      id TEXT PRIMARY KEY, task TEXT NOT NULL, attempt TEXT NOT NULL, session TEXT NOT NULL,
      caller TEXT NOT NULL, retry_key TEXT NOT NULL, content TEXT NOT NULL, mode TEXT NOT NULL,
      interrupt INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT, receipt TEXT, created INTEGER NOT NULL,
      UNIQUE(caller,attempt,retry_key));
      CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(attempt,state);
      CREATE TABLE IF NOT EXISTS attempt_stalls(attempt TEXT PRIMARY KEY, stop_reason TEXT NOT NULL, message TEXT, at INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS delivery_slot_released AFTER UPDATE OF expires ON launch_slots WHEN OLD.expires=-1 AND NEW.expires=0
      BEGIN UPDATE deliveries SET state='failed',reason='Session exited before delivery' WHERE task=NEW.task AND state='queued'; END;
      DROP TRIGGER IF EXISTS delivery_approval_decision;
      CREATE TRIGGER delivery_approval_decision AFTER UPDATE OF decision ON task_approvals WHEN NEW.decision IN ('approved','denied') AND OLD.decision IS NULL
      BEGIN INSERT INTO deliveries(id,task,attempt,session,caller,retry_key,content,mode,interrupt,state,created)
        SELECT lower(hex(randomblob(16))),t.id,a.id,a.session_id,t.source,'approval:'||NEW.id,
        'Operator decision: '||NEW.decision||char(10)||'Approval question: '||NEW.question,'immediate',0,'queued',NEW.decided
        FROM tasks t JOIN task_attempts a ON a.task_id=t.id JOIN launch_slots s ON s.task=t.id
        WHERE a.id=NEW.attempt AND a.session_id IS NOT NULL AND s.expires=-1 AND json_extract(a.plan,'$.delivery') IN (${adaptersSql}); END;
      CREATE TRIGGER IF NOT EXISTS delivery_task_closed AFTER UPDATE OF status ON tasks WHEN NEW.status IN ${closed}
      BEGIN UPDATE deliveries SET state='failed',reason='Task closed before delivery' WHERE task=NEW.id AND state='queued'; END;
      CREATE TRIGGER IF NOT EXISTS delivery_attempt_changed AFTER INSERT ON task_attempts
      BEGIN UPDATE deliveries SET state='failed',reason='Attempt superseded' WHERE task=NEW.task_id AND attempt<>NEW.id AND state='queued'; END;`);
  }

  enqueue(caller: string, target: Target, body: unknown, config?: TaskLaunch) {
    if (
      !object(body) ||
      Object.keys(body).some((k) => !["content", "mode", "interrupt", "idempotencyKey"].includes(k)) ||
      !validText(body.content, 32768) ||
      !validText(body.idempotencyKey, 128) ||
      body.idempotencyKey.startsWith("approval:") ||
      (body.mode !== "active" && body.mode !== "immediate") ||
      (body.interrupt !== undefined && typeof body.interrupt !== "boolean") ||
      (body.interrupt && body.mode !== "immediate")
    )
      throw reject(400, "Expected content, mode, idempotencyKey and optional immediate interrupt");
    const { content, idempotencyKey } = body,
      mode = String(body.mode),
      interrupt = Number(body.interrupt === true);
    return transaction(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT a.id,a.plan,t.source,t.status,s.expires FROM task_attempts a JOIN tasks t ON t.id=a.task_id
        LEFT JOIN launch_slots s ON s.task=t.id WHERE t.id=? AND a.session_id=? ORDER BY a.rowid DESC LIMIT 1`,
        )
        .get(target.task, target.session);
      if (
        !row ||
        (row.source !== caller &&
          !config?.applications[String(row.source)]?.deliveryCallers?.includes(caller))
      )
        throw reject(404, "Unknown managed session");
      const prior = this.db
        .prepare("SELECT * FROM deliveries WHERE attempt=? AND caller=? AND retry_key=?")
        .get(row.id!, caller, idempotencyKey);
      if (prior) {
        if (prior.content !== content || prior.mode !== mode || prior.interrupt !== interrupt)
          throw reject(409, "Delivery key conflict");
        return this.lookup(caller, target, String(prior.id));
      }
      if (interrupt && !config?.applications[caller]?.allowDeliveryInterrupt)
        throw reject(403, "Caller cannot interrupt a turn");
      const current = this.db
        .prepare("SELECT id FROM task_attempts WHERE task_id=? ORDER BY rowid DESC LIMIT 1")
        .get(target.task);
      let reason: string | null = null;
      if (row.id !== current?.id || row.expires !== -1) reason = "Session no longer active";
      else if (!["running", "reconciling", "paused", "launching"].includes(String(row.status)))
        reason = "Task closed before delivery";
      else if (!isDeliveryAdapter(JSON.parse(String(row.plan ?? "null"))?.delivery))
        reason = "Session has no supported chat delivery adapter";
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO deliveries(id,task,attempt,session,caller,retry_key,content,mode,interrupt,state,reason,created)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          target.task,
          row.id!,
          target.session,
          caller,
          idempotencyKey,
          content,
          mode,
          interrupt,
          reason ? "failed" : "queued",
          reason,
          Date.now(),
        );
      return this.lookup(caller, target, id);
    });
  }
  lookup(caller: string, target: Target, id: string) {
    return this.db
      .prepare("SELECT " + view + " FROM deliveries WHERE id=? AND task=? AND session=? AND caller=?")
      .get(id, target.task, target.session, caller);
  }
}
