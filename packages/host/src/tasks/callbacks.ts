import { createHash, createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TaskLaunch } from "./routing.js";

const destinationId = (url: string) => createHash("sha256").update(url).digest("hex");
const delays = [1000, 5000, 30000, 120000, 600000];
export class TaskCallbacks {
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  constructor(
    private db: DatabaseSync,
    private config?: TaskLaunch,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS task_callbacks(
      id TEXT PRIMARY KEY, task TEXT NOT NULL, source TEXT NOT NULL, destination TEXT NOT NULL,
      kind TEXT NOT NULL, at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      due INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS callback_due ON task_callbacks(delivered,due);
      CREATE TEMP TABLE IF NOT EXISTS callback_routes(source TEXT PRIMARY KEY,destination TEXT NOT NULL);
      DELETE FROM callback_routes;
      CREATE TEMP TRIGGER IF NOT EXISTS enqueue_callback AFTER INSERT ON main.task_events BEGIN
        INSERT INTO task_callbacks(id,task,source,destination,kind,at)
        SELECT lower(hex(randomblob(16))),t.id,t.source,r.destination,NEW.kind,NEW.at
        FROM tasks t JOIN callback_routes r ON r.source=t.source WHERE t.id=NEW.task_id;
      END;`);
    const insert = db.prepare("INSERT INTO callback_routes VALUES(?,?)");
    for (const [source, app] of Object.entries(config?.applications ?? {})) {
      const callback = app.integrations?.callback;
      if (callback) insert.run(source, destinationId(callback.url));
    }
  }
  start() {
    this.timer = setInterval(() => {
      void this.tick().catch(() => console.error("Task callback dispatch failed"));
    }, 1000).unref();
  }
  async stop() {
    clearInterval(this.timer);
    await this.pending;
  }
  tick() {
    this.pending ??= this.run().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async run() {
    const rows = this.db
      .prepare(
        "SELECT * FROM task_callbacks JOIN callback_routes USING(source,destination) WHERE delivered=0 AND due<=? AND attempts<? ORDER BY task_callbacks.rowid LIMIT 8",
      )
      .all(Date.now(), delays.length);
    await Promise.all(
      rows.map(async (row) => {
        const dest = this.config?.applications[String(row.source)]?.integrations?.callback;
        if (!dest || destinationId(dest.url) !== row.destination) return;
        const n = Number(row.attempts);
        const claim = this.db
          .prepare(
            "UPDATE task_callbacks SET attempts=attempts+1,due=? WHERE id=? AND attempts=? AND delivered=0",
          )
          .run(Date.now() + 6000 + delays[n]!, row.id!, n);
        if (!claim.changes) return;
        const body = JSON.stringify({
          eventId: row.id,
          taskId: row.task,
          source: row.source,
          event: row.kind,
          at: row.at,
        });
        const signature = createHmac("sha256", dest.secret).update(body).digest("hex");
        try {
          const response = await fetch(dest.url, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(5000),
            headers: { "content-type": "application/json", "x-switchboard-signature": "sha256=" + signature },
            body,
          });
          if (response.ok) this.db.prepare("UPDATE task_callbacks SET delivered=1 WHERE id=?").run(row.id!);
          await response.body?.cancel();
        } catch {
          /* The durable claim schedules the next bounded retry. */
        }
      }),
    );
  }
}
