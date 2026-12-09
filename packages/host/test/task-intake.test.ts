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

test("generic intake accepts new sources and protects registered identities", async t => {
  const app = Fastify();
  t.after(() => app.close());
  const tasks = new Map();
  await registerTaskIntake(app, { reserved: "legacy-token" }, {
    accept(source, body) { tasks.set(source, body); return {id:"task-id", created:true}; },
    lookup(source) { return tasks.get(source); },
  }, undefined, {key:"shared-fixture-key"});
  const payload = {source:"new-app", harness:"pi", prompt:"inspect", mcpServers:[
    {name:"new-tools", transport:"http", url:"http://127.0.0.1:7781/mcp"}]};
  const post = (remoteAddress:string, headers:Record<string,string>={}, body:unknown=payload) =>
    app.inject({method:"POST",url:"/tasks",remoteAddress,headers,payload:JSON.stringify(body)});
  const json = {"content-type":"application/json"};
  assert.equal((await post("127.0.0.1",json)).statusCode,202);
  assert.ok(tasks.has("new-app"));
  assert.equal((await app.inject({url:"/tasks/task-id",remoteAddress:"127.0.0.1",headers:{"x-switchboard-source":"new-app"}})).statusCode,200);
  assert.equal((await post("127.0.0.1",json,{...payload,source:"reserved"})).statusCode,400);
  assert.equal((await post("127.0.0.1",json,{...payload,prompt:""})).statusCode,400);
  assert.equal((await post("127.0.0.1",{...json,origin:"https://example.org"})).statusCode,401);
  assert.equal((await post("127.0.0.1",{...json,"x-forwarded-for":"192.0.2.2"})).statusCode,401);
  assert.equal((await post("192.0.2.2",json)).statusCode,401);
  assert.equal((await post("192.0.2.2",{...json,authorization:"Bearer shared-fixture-key"})).statusCode,202);
});
