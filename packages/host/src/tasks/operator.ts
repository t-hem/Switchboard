import type { DatabaseSync } from "node:sqlite";
import type { TaskLaunch } from "./routing.js";

/**
 * A running task whose latest attempt reported a harness stop is shown as "stalled".
 * The stored status stays "running": follow-up deliveries and recovery still apply.
 */
export function reportedStatus(table: string) {
  return `CASE WHEN ${table}.status='running' AND EXISTS(SELECT 1 FROM attempt_stalls s WHERE s.attempt=
    (SELECT id FROM task_attempts WHERE task_id=${table}.id ORDER BY rowid DESC LIMIT 1)) THEN 'stalled' ELSE ${table}.status END`;
}


export class TaskOperator {
  constructor(private db: DatabaseSync) {
    db.exec("CREATE TABLE IF NOT EXISTS application_hosts(source TEXT PRIMARY KEY,host TEXT NOT NULL)");
  }
  sources(): string[] {
    return this.db.prepare("SELECT DISTINCT source FROM tasks ORDER BY source").all().map(row=>String(row.source));
  }
  /** Tasks holding one of the source's concurrency slots, counted exactly as the gate counts them. */
  active(source: string): number {
    return Number(this.db.prepare("SELECT count(*) AS n FROM launch_slots WHERE source=? AND (expires=-1 OR expires>?)").get(source, Date.now())?.n ?? 0);
  }
  routes(config?: TaskLaunch, limit?: number) {
    const applications = config?.applications ?? {};
    const sources = new Set([
      ...Object.keys(applications),
      ...this.sources(),
    ]);
    return [...sources].sort().map((source) => ({
      source,
      hosts: config?.genericWorker && !config.genericWorker.reservedSources.includes(source)
        ? [config.genericWorker.host]
        : [...new Set(Object.values(applications[source]?.profiles ?? {}).flat().map(option => option.host))],
      selectedHost:
        this.db.prepare("SELECT host FROM application_hosts WHERE source=?").get(source)?.host ?? null,
      active: this.active(source),
      ...(limit !== undefined && { limit }),
    }));
  }
  select(config: TaskLaunch | undefined, source: string, host: unknown) {
    const route = this.routes(config).find((r) => r.source === source);
    if (!route || (host !== null && (typeof host !== "string" || !route.hosts.includes(host)))) return false;
    if (host === null) this.db.prepare("DELETE FROM application_hosts WHERE source=?").run(source);
    else this.db.prepare("INSERT OR REPLACE INTO application_hosts VALUES(?,?)").run(source, host);
    return true;
  }
  list(before: number, source?: string) {
    return this.db
      .prepare(
        `SELECT rowid AS cursor,id,source,${reportedStatus("tasks")} AS status,created_at AS createdAt,
      substr(coalesce(json_extract(request,'$.launch.label'),json_extract(request,'$.instructions')),1,160) AS title
      FROM tasks WHERE rowid<? AND (? IS NULL OR source=?) ORDER BY rowid DESC LIMIT 51`,
      )
      .all(before, source ?? null, source ?? null);
  }
  origins(keys: string[]) {
    return this.db
      .prepare(
        `SELECT a.id AS attempt,a.session_id AS sessionId,t.id AS taskId,t.source,
      coalesce(json_extract(a.plan,'$.kind'),'temporary') AS kind FROM task_attempts a JOIN tasks t ON t.id=a.task_id
      WHERE a.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(keys));
  }
  detail(id: string) {
    const task = this.db
      .prepare(`SELECT id,source,${reportedStatus("tasks")} AS status,status AS raw,created_at AS createdAt,result FROM tasks WHERE id=?`)
      .get(id);
    if (!task) return null;
    const { raw, ...shown } = task;
    const stop = this.db.prepare("SELECT acknowledged,last_sent AS sentAt FROM task_stops WHERE task=?").get(id);
    return {
      ...shown,
      /** The stored status, for the execution view; not shown. */
      raw: String(raw),
      result: task.result === null ? null : JSON.parse(String(task.result)),
      stop: stop ? { sentAt: Number(stop.sentAt) || null, acknowledged: stop.acknowledged === 1 } : null,
      events: this.db.prepare("SELECT at,kind FROM task_events WHERE task_id=? ORDER BY rowid").all(id),
      attempts: this.db
        .prepare(
          `SELECT a.id,a.host,a.session_id AS sessionId,coalesce(json_extract(a.plan,'$.kind'),'temporary') AS kind,
        coalesce(json_extract(a.plan,'$.onCompletion'),'preserve') AS onCompletion,a.created_at AS createdAt,
        a.ended_at AS endedAt,a.exit_code AS exitCode,a.exit_reason AS exitReason,a.error,
        s.stop_reason AS stallReason,s.message AS stallMessage,s.at AS stalledAt
        FROM task_attempts a LEFT JOIN attempt_stalls s ON s.attempt=a.id WHERE a.task_id=? ORDER BY a.rowid`,
        )
        .all(id)
        .map(({ error, stallReason, stallMessage, stalledAt, ...a }) => ({
          ...a,
          error: error === null ? null : JSON.parse(String(error)),
          stall: stalledAt === null ? null : { stopReason: stallReason, message: stallMessage, at: stalledAt },
        })),
    };
  }
}
