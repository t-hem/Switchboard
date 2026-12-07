import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { TaskStore } from "../src/tasks/store.js";
import { defaultPolicy } from "../src/tasks/gate.js";
import { registerTaskIntake } from "../src/tasks/intake.js";

test("intake audits each HTTP request and reserves capacity before calling JEV", async t => {
  let calls = 0;
  const store = new TaskStore(":memory:", "fixture", defaultPolicy, async () => {
    calls++;
    return Response.json({ model: "fixture-version", answers: { launch: { type: "noul", noul: 0.1 } } });
  });
  const app = Fastify();
  await registerTaskIntake(app, { jobs: "one", logs: "two" }, store);
  t.after(async () => { await app.close(); await store.gate.drain(); store.close(); });
  const post = (token: string, instructions: string, key: string) => app.inject({
    method: "POST", url: "/tasks", headers: { authorization: "Bearer " + token },
    payload: { version: 1, instructions, deduplication_key: key },
  });
  await post("one", "draft", "a");
  store.gate.setEnabled(true);
  await post("one", "draft", "a");
  await post("one", "changed", "a");
  await post("one", "second", "b");
  await post("two", "check logs", "a");
  await store.gate.drain();
  await post("two", "again", "b");
  await post("invalid", "secret", "x");
  assert.equal(calls, 1);
  const rows = store.gate.list().reverse();
  assert.deepEqual(rows.map(r => r.http_status), [202,202,409,202,202,202,401]);
  for (const [i, pattern] of [/JEV off/, /Duplicate/, /different content/, /concurrency/, /below threshold/, /cooldown/].entries()) {
    assert.match(String(rows[i]?.reason), pattern);
  }
  assert.equal(store.gate.detail(Number(rows[6]?.id))?.request, null);
  assert.equal((store.gate.detail(Number(rows[4]?.id))?.jev_response as any).body.model, "fixture-version");
});
