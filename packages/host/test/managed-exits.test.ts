import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedExits } from "../src/tasks/managed-exits.js";
import type { Session } from "../src/types.js";

test("worker reads deployed exit records and persists confirmed managed exits", () => {
  const temp = mkdtempSync(path.join(tmpdir(), "sw-exits-"));
  const file = path.join(temp, "presence.sqlite");
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE managed_exits(attempt TEXT PRIMARY KEY,session TEXT NOT NULL); INSERT INTO managed_exits VALUES('old','original')");
  old.close();
  let journal = new ManagedExits(file);
  try {
    const session: Session = {
      id: "session",
      agent: "pi",
      cwd: "/tmp",
      label: "task",
      status: "running",
      exitCode: null,
      pid: 10,
      cols: 80,
      rows: 24,
      createdAt: 1,
      lastOutputAt: 1,
      idempotencyKey: "attempt",
      managed: { source: "jobs", taskId: "one", kind: "temporary" },
    };
    assert.equal(journal.exit("old")?.id, "original");
    journal.record(session);
    journal.record({...session, managed:undefined, status:"exited"});
    assert.equal(journal.exit("attempt"), undefined);
    journal.record({...session,status:"exited"});
    journal.close();
    journal = new ManagedExits(file);
    assert.deepEqual(journal.exit("attempt"), {id:"session",idempotencyKey:"attempt",status:"exited"});
  } finally {
    journal.close();
    rmSync(temp,{recursive:true,force:true});
  }
});
