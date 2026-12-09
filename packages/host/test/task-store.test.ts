import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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

test("existing submissions keep their retry keys when external IDs are added", t => {
  const dir = mkdtempSync(path.join(tmpdir(),"task-schema-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,"tasks.sqlite");
  const legacy = new DatabaseSync(file);
  const request = {version:1 as const,instructions:"original",deduplication_key:"retry-1"};
  legacy.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,source TEXT NOT NULL,request TEXT NOT NULL,
    retry_key TEXT,status TEXT NOT NULL,created_at INTEGER NOT NULL,result TEXT,UNIQUE(source,retry_key))`);
  legacy.prepare("INSERT INTO tasks VALUES('old','client',?,'retry-1','completed',0,NULL)").run(JSON.stringify(request));
  legacy.close();
  const migrated = new TaskStore(file);
  try {
    assert.deepEqual(migrated.accept("client",request).detail,{taskId:"old",externalId:null,sessionId:null});
    migrated.submit("client",{...request,id:"external",deduplication_key:"retry-2"});
  } finally { migrated.close(); }
  const reopened = new TaskStore(file);
  try {
    const retry = reopened.accept("client",{...request,id:"external",deduplication_key:"retry-2"});
    assert.equal(retry.created,false);
    assert.equal(retry.detail?.externalId,"external");
  } finally { reopened.close(); }
});

test("the source filter includes historical sources outside the current page", () => {
  const store = new TaskStore(":memory:");
  try {
    store.submit("archived", {version:1, instructions:"earliest"});
    for (let n=0;n<52;n++) store.submit("recent", {version:1, instructions:String(n)});
    assert.ok(store.operator.list(Number.MAX_SAFE_INTEGER).every(task=>task.source==="recent"));
    assert.deepEqual(store.operator.sources(),["archived","recent"]);
  } finally { store.close(); }
});
