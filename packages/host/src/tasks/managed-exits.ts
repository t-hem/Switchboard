import { DatabaseSync } from "node:sqlite";
import type { Session } from "../types.js";

// Keep exit evidence after the PTY is removed from the worker inventory.
export class ManagedExits {
  private db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS managed_exits(attempt TEXT PRIMARY KEY,session TEXT NOT NULL);`);
  }

  record(session: Session) {
    if (session.managed && session.idempotencyKey && session.status === "exited")
      this.db.prepare("INSERT OR IGNORE INTO managed_exits VALUES(?,?)").run(session.idempotencyKey, session.id);
  }

  exit(attempt: string) {
    const row = this.db.prepare("SELECT session FROM managed_exits WHERE attempt=?").get(attempt);
    return row && { id: row.session, idempotencyKey: attempt, status: "exited" };
  }
  close() { this.db.close(); }
}
