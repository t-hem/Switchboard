import { isDeliveryAdapter, deliveryAdapters } from "./adapters.js";
import { randomUUID, createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { bearerToken } from "../auth.js";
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
      else if (interrupt && JSON.parse(String(row.plan)).delivery !== "pi-v1")
        reason = "Harness does not support interruption";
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
  registerAdapter(app: FastifyInstance, config?: TaskLaunch) {
    app.post("/task-delivery/:operation", { bodyLimit: 4096 }, async (req, reply) => {
      const token = bearerToken(req.headers.authorization);
      if (req.headers.origin || !token) return reply.code(401).send({ error: "Invalid adapter credential" });
      const claimed = transaction(this.db, () => {
        const attempt = this.db
          .prepare(
            `SELECT a.id,json_extract(a.plan,'$.delivery') AS adapter,t.status,t.source,s.expires FROM attempt_tokens k JOIN task_attempts a ON a.id=k.attempt
        JOIN tasks t ON t.id=a.task_id LEFT JOIN launch_slots s ON s.task=t.id WHERE k.hash=? AND json_extract(a.plan,'$.delivery') IN (${adaptersSql},'pi-retired')
        AND a.id=(SELECT id FROM task_attempts WHERE task_id=t.id ORDER BY rowid DESC LIMIT 1)`,
          )
          .get(createHash("sha256").update(token).digest("hex"));
        if (!attempt) throw reject(401, "Invalid adapter credential");
        const body = req.body,
          operation = (req.params as { operation: string }).operation;
        if (!object(body)) throw reject(400, "Expected adapter payload");
        if (operation === "retire") {
          this.db
            .prepare("UPDATE task_attempts SET plan=json_set(plan,'$.delivery','pi-retired') WHERE id=?")
            .run(attempt.id!);
          this.db
            .prepare(
              "UPDATE deliveries SET state='failed',reason='Harness chat detached' WHERE attempt=? AND state='queued'",
            )
            .run(attempt.id!);
          return;
        }
        if (operation === "claim") {
          if (typeof body.idle !== "boolean") throw reject(400, "Expected harness readiness");
          if (!isDeliveryAdapter(attempt.adapter) || attempt.status !== "running" || attempt.expires !== -1) return;

          const rows = this.db
            .prepare(
              `SELECT id,caller,content,mode,interrupt FROM deliveries WHERE attempt=? AND state='queued'
            AND (?=1 OR interrupt=1) ORDER BY CASE mode WHEN 'immediate' THEN 0 ELSE 1 END,rowid`,
            )
            .iterate(attempt.id!, Number(body.idle));
          for (const row of rows) {
            if (
              (row.caller !== attempt.source &&
                !config?.applications[String(attempt.source)]?.deliveryCallers?.includes(
                  String(row.caller),
                )) ||
              (row.interrupt && !config?.applications[String(row.caller)]?.allowDeliveryInterrupt)
            ) {
              this.db
                .prepare("UPDATE deliveries SET state='failed',reason='Caller permission revoked' WHERE id=?")
                .run(row.id!);
              continue;
            }
            const receipt = randomUUID();
            this.db
              .prepare(
                "UPDATE deliveries SET state='uncertain',reason='Awaiting harness acknowledgement',receipt=? WHERE id=?",
              )
              .run(receipt, row.id!);
            return { id: row.id, content: row.content, interrupt: !!row.interrupt, receipt };
          }
          return;
        }
        if (operation === "turn") {
          // The harness's agent run settled. A stop reason marks it stalled until the next run starts.
          if (body.stopReason === null) {
            this.db.prepare("DELETE FROM attempt_stalls WHERE attempt=?").run(attempt.id!);
            return;
          }
          if (!validText(body.stopReason, 32) || (body.message !== undefined && typeof body.message !== "string"))
            throw reject(400, "Invalid turn report");
          if (attempt.status !== "running") return;
          const message = typeof body.message === "string" && body.message.trim() ? body.message.slice(0, 1000) : null;
          this.db.prepare("INSERT OR REPLACE INTO attempt_stalls VALUES(?,?,?,?)").run(attempt.id!, body.stopReason, message, Date.now());
          this.db.prepare("INSERT INTO task_events SELECT task_id,?,? FROM task_attempts WHERE id=?")
            .run(Date.now(), ("Harness stalled (" + body.stopReason + ")" + (message ? ": " + message : "")).slice(0, 300), attempt.id!);
          return;
        }
        if (operation !== "ack") throw reject(404, "Unknown operation");
        if (
          !validText(body.id, 128) ||
          !validText(body.receipt, 128) ||
          (body.outcome !== "delivered" && body.outcome !== "deferred" && body.outcome !== "failed")
        )
          throw reject(400, "Invalid acknowledgement");
        const row = this.db
          .prepare("SELECT state FROM deliveries WHERE attempt=? AND id=? AND receipt=?")
          .get(attempt.id!, body.id, body.receipt);
        if (!row) throw reject(409, "Stale receipt");
        if (row.state === "uncertain") {
          const state =
            body.outcome === "delivered"
              ? "delivered"
              : body.outcome !== "failed" && isDeliveryAdapter(attempt.adapter) &&
                  attempt.expires === -1 &&
                  ["running", "reconciling", "paused"].includes(String(attempt.status))
                ? "queued"
                : "failed";
          this.db
            .prepare(
              "UPDATE deliveries SET state=?,reason=?,receipt=CASE WHEN ?='queued' THEN NULL ELSE receipt END WHERE id=?",
            )
            .run(state, state === "failed" ? "Harness rejected the delivery or the session ended" : null, state, body.id);
        }
        return;
      });
      return claimed ?? reply.code(204).send();
    });
  }
}
