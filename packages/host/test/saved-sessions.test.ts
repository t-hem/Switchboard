import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MAX_UNNAMED, SavedSessions } from "../src/saved-sessions.ts";

test("saved sessions survive a restart, newest first, under their current names", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-saved-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "saved.json");
  const names = new Map([["a", "Build review"]]);
  const open = () => new SavedSessions(file, (c) => names.get(c.id));
  const saved = open();
  const conv = (id: string) => ({ harness: "vibe", profile: "", id });
  saved.save(conv("a"), { agent: "vibe", cwd: "/a" }, 1);
  saved.save(conv("b"), { agent: "vibe", cwd: "/b", label: "Launch label" }, 2);
  saved.save(conv("a"), { agent: "vibe", cwd: "/a", title: "harness title" }, 3);
  assert.deepEqual(open().list().map((s) => [s.conversationId, s.name, s.title, s.lastUsedAt]), [["a", "Build review", "harness title", 3], ["b", "Launch label", undefined, 2]]);
  names.set("a", "Renamed");
  assert.equal(saved.list()[0]!.name, "Renamed");

  for (let i = 0; i < MAX_UNNAMED + 5; i++) saved.save(conv(`n${i}`), { agent: "vibe", cwd: "/n" }, 10 + i);
  const ids = open().list().map((s) => s.conversationId);
  assert.equal(ids.length, MAX_UNNAMED + 2);
  assert.ok(ids.includes("a") && ids.includes("b") && !ids.includes("n4") && ids.includes("n5"), "only the oldest unnamed ones go");
});
