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

test("JEV approval expires and a provider error leaves the task held", async () => {
  const store = new TaskStore(":memory:", "fixture", { ...defaultPolicy, cooldownMs: 0 }, async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.state.instructions === "offline") throw new Error("transport unavailable");
    return Response.json({ model: "fixture", answers: { launch: { type: "noul", noul: 0.95 } } });
  });
  try {
    store.gate.setEnabled(true);
    const allowed = store.accept("alpha", { version: 1, instructions: "proceed" });
    const failed = store.accept("beta", { version: 1, instructions: "offline" });
    await store.gate.drain();
    assert.equal(store.lookup("alpha", allowed.id)?.status, "ready");
    assert.equal(store.lookup("beta", failed.id)?.status, "held");
    assert.match(String(store.gate.list()[0]?.reason), /transport unavailable/);
  } finally { store.close(); }
  const short = new TaskStore(":memory:", undefined, { ...defaultPolicy, deadlineMs: 1 });
  try {
    const task = short.accept("alpha", { version: 1, instructions: "expires" });
    await new Promise(resolve => setTimeout(resolve, 8));
    assert.equal(short.lookup("alpha", task.id)?.status, "held");
    assert.match(String(short.gate.list()[0]?.reason), /JEV off.*deadline expired/);
  } finally { short.close(); }
});
