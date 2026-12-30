import { DatabaseSync } from "node:sqlite";
import type { Session } from "../types.js";

// Keep exit evidence after the PTY is removed from the worker inventory.
export class ManagedExits {
  private db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS managed_exits(attempt TEXT PRIMARY KEY,session TEXT NOT NULL);`);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('managed_exits') WHERE name='failure'").get())
      this.db.exec("ALTER TABLE managed_exits ADD COLUMN failure TEXT");
  }

  record(session: Session) {
    if (session.managed && session.idempotencyKey && session.status === "exited")
      this.db.prepare("INSERT OR IGNORE INTO managed_exits(attempt,session,failure) VALUES(?,?,?)").run(session.idempotencyKey, session.id, session.failure ?? null);
  }

  exit(attempt: string) {
    const row = this.db.prepare("SELECT session,failure FROM managed_exits WHERE attempt=?").get(attempt);
    return row && { id: row.session, idempotencyKey: attempt, status: "exited", ...(typeof row.failure === "string" && { failure: row.failure }) };
  }
  close() { this.db.close(); }
}
