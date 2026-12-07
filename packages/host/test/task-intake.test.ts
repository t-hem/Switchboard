import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { registerTaskIntake } from "../src/tasks/intake.js";

test("two callers share v1 and have separate task inventories", async t => {
  const app = Fastify();
  t.after(() => app.close());
  const rows = new Map();
  await registerTaskIntake(app, { jobs: "one", monitor: "two" }, {
    accept(source, body) { rows.set(source, body); return { id: source, created: true }; },
    lookup(source, id) { return source === id ? rows.get(id) : null; },
  });
  for (const [source, token, context] of [
    ["jobs", "one", { posting: 123 }], ["monitor", "two", { extra: ["field"] }],
  ] as const) {
    const headers = { authorization: "Bearer " + token };
    const payload = { version: 1, instructions: "Investigate", context };
    const result = await app.inject({ method: "POST", url: "/tasks", headers, payload });
    assert.equal(result.statusCode, 202);
    assert.deepEqual((await app.inject({ url: "/tasks/" + source, headers })).json(), payload);
    for (const change of [{ version: 2 }, { instructions: " " }, { source: "other" }, { context: [] }]) {
      assert.equal((await app.inject({ method: "POST", url: "/tasks", headers, payload: { ...payload, ...change } })).statusCode, 400);
    }
  }
  assert.equal((await app.inject({ url: "/tasks/jobs", headers: { authorization: "Bearer two" } })).statusCode, 404);
  assert.equal((await app.inject({ url: "/tasks/jobs" })).statusCode, 401);
});
