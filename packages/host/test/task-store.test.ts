import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskStore } from "../src/tasks/store.js";

test("durable caller-scoped intake survives restart and overlapping retries", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "tasks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "tasks.sqlite");
  const a = new TaskStore(file), b = new TaskStore(file);
  const task = { version: 1 as const, instructions: "test", deduplication_key: "k", context: { a: 1, b: 2 } };
  let id: string;
  try {
    const ids = await Promise.all([a,b,a,b].map(async store => store.submit("first", task)));
    id = ids[0]!;
    assert.equal(new Set(ids).size, 1);
    assert.notEqual(b.submit("second", task), id);
    assert.equal(b.lookup("second", id), null);
    assert.throws(() => a.submit("first", { ...task, instructions: "changed" }), { statusCode: 409 });
  } finally { a.close(); b.close(); }
  const restored = new TaskStore(file);
  try {
    assert.equal(restored.submit("first", { ...task, context: { b: 2, a: 1 } }), id);
    assert.equal(restored.lookup("first", id)?.events.length, 1);
  } finally { restored.close(); }
});
