import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { object } from "./launch-request.js";

export function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  };
}
export const shortText = { type: "string", minLength: 1, maxLength: 2048 };
export const approvalTool = tool(
  "request_approval",
  "Pause and ask the operator for a decision. Repeat the same question to retrieve its decision before proceeding.",
  { question: shortText },
  ["question"],
);
export function validText(value: unknown, limit = 2048): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= limit;
}
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
export class Approvals {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS task_approvals(
      id TEXT PRIMARY KEY, task TEXT NOT NULL, attempt TEXT NOT NULL, question TEXT NOT NULL,
      decision TEXT, created INTEGER NOT NULL, decided INTEGER, UNIQUE(attempt,question))`);
  }
  list(task?: string) {
    return task
      ? this.db.prepare("SELECT * FROM task_approvals WHERE task=? ORDER BY rowid").all(task)
      : this.db.prepare("SELECT * FROM task_approvals WHERE decision IS NULL ORDER BY rowid").all();
  }
  request(task: string, attempt: string, args: unknown) {
    if (!object(args) || !validText(args.question) || Object.keys(args).length !== 1)
      throw Error("Expected a question");
    const question = args.question;
    return transaction(this.db, () => {
      const prior = this.db
        .prepare("SELECT id,decision FROM task_approvals WHERE attempt=? AND question=?")
        .get(attempt, question);
      if (prior) return prior;
      if (
        !this.db
          .prepare(
            "UPDATE tasks SET status='paused' WHERE id=? AND status IN ('running','launching','reconciling','awaiting_result')",
          )
          .run(task).changes
      )
        throw Error("Task cannot request another approval now");
      const id = randomUUID();
      this.db
        .prepare("INSERT INTO task_approvals(id,task,attempt,question,created) VALUES(?,?,?,?,?)")
        .run(id, task, attempt, question, Date.now());
      this.db.prepare("INSERT INTO task_events VALUES(?,?,'Approval requested')").run(task, Date.now());
      return { id, decision: null };
    });
  }
  decide(id: string, decision: string) {
    return transaction(this.db, () => {
      const row = this.db.prepare("SELECT * FROM task_approvals WHERE id=?").get(id);
      if (!row) return false;
      if (row.decision) return row.decision === decision;
      const changed = this.db
        .prepare(
          `UPDATE tasks SET status=CASE WHEN EXISTS(SELECT 1 FROM launch_slots WHERE task=tasks.id AND expires=-1)
        THEN 'reconciling' ELSE 'awaiting_result' END WHERE id=? AND status='paused' AND ?=(SELECT id FROM task_attempts WHERE task_id=? ORDER BY rowid DESC LIMIT 1)`,
        )
        .run(row.task!, row.attempt!, row.task!);
      if (!changed.changes) return false;
      this.db
        .prepare("UPDATE task_approvals SET decision=?,decided=? WHERE id=?")
        .run(decision, Date.now(), id);
      this.db
        .prepare("INSERT INTO task_events VALUES(?,?,?)")
        .run(row.task!, Date.now(), "Approval " + decision);
      return true;
    });
  }
}

export type Relation = { parent: string; attempt: string; kind: "escalation" | "child" };
const relatedProperties = {
  instructions: { type: "string", minLength: 1, maxLength: 16384 },
  context: { type: "object", description: "Investigation findings and handoff details" },
  key: { type: "string", minLength: 1, maxLength: 128 },
  profile: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,64}$" },
};
export const childTool = tool(
  "request_task",
  "Submit related work through the originating application's normal intake. Repeat a stable key to retrieve the same child.",
  relatedProperties,
  ["instructions", "context", "key"],
);
export const escalationTool = tool(
  "request_escalation",
  "Submit a follow-up investigation to a configured stronger profile through normal intake. Use a stable key for retries.",
  relatedProperties,
  ["instructions", "context", "key", "profile"],
);
export function relatedRequest(
  parent: import("./intake.js").TaskRequest,
  link: Relation,
  args: unknown,
  profiles: Record<string, unknown>,
) {
  if (
    !object(args) ||
    !validText(args.instructions, 16384) ||
    !validText(args.key, 128) ||
    !object(args.context) ||
    Object.keys(args).some((k) => !Object.hasOwn(relatedProperties, k)) ||
    (link.kind === "escalation" && !args.profile) ||
    (args.profile !== undefined &&
      (typeof args.profile !== "string" || !Object.hasOwn(profiles, args.profile)))
  )
    throw Error("Expected instructions, context, stable key and a configured profile for escalation");
  const request: import("./intake.js").TaskRequest = {
    version: 1,
    instructions: args.instructions,
    context: {
      parentTaskId: link.parent,
      parentInstructions: parent.instructions,
      parentContext: parent.context ?? {},
      handoff: args.context,
    },
    deduplication_key: [link.parent, link.attempt, link.kind, args.key].join("/"),
    ...(typeof args.profile === "string" ? { execution: { profile: args.profile } } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(request)) > 65536)
    throw Error("Related task exceeds the intake size limit");
  return request;
}
