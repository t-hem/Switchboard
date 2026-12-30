import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { MAX_CONTENT } from "../src/session-delivery.js";
import { registerTaskIntake, submission } from "../src/tasks/intake.js";

test("intake always checks its key and reports missing launch fields", async t => {
  const app = Fastify();
  t.after(() => app.close());
  const rows = new Map();
  await registerTaskIntake(app, "shared", {
    accept(source, body) { rows.set(source,body); return {id:source,created:true}; },
    async finishLaunch(_,id) { return {status:201,body:{id,sessionId:"pty"}}; },
    lookup(source,id) { return source===id ? rows.get(source) : null; },
  });
  const post = (payload:Record<string,unknown>, headers:Record<string,string>={authorization:"Bearer shared"})=>
    app.inject({method:"POST",url:"/tasks",payload,headers});
  const body={source:"new-app", harness:"pi",model:"test"};
  assert.deepEqual((await post(body,{})).json().missing,["Authorization"]);
  assert.equal((await post(body,{authorization:"Bearer old-app-key"})).statusCode,401);
  assert.deepEqual((await post({})).json().missing,["source","harness","model"]);
  assert.equal((await post(body)).statusCode,201);
  assert.equal(rows.get("new-app").instructions,"");
  assert.equal(rows.get("new-app").launch.model,"test");
  assert.equal((await post({...body,extra:true})).statusCode,400);
  assert.equal((await post({...body,prompt:""})).statusCode,400);
  for(const [source,status] of [["new-app",200],["other",404]] as const){
    assert.equal((await app.inject({url:"/tasks/new-app",headers:{authorization:"Bearer shared","x-switchboard-source":source}})).statusCode,status);
  }
});

test("a prompt no session would take is refused at intake, also on the route with the larger body limit", async t => {
  const app = Fastify();
  t.after(() => app.close());
  let accepted = 0;
  app.post("/sessions", async (req, reply) => submission(req, reply, {
    accept() { accepted++; return {id:"t",created:true}; },
    async finishLaunch() { return {status:201,body:{id:"t"}}; },
    lookup() { return null; },
  }));
  const post = (fields: Record<string, unknown>) => app.inject({method:"POST",url:"/sessions",payload:{source:"app",harness:"pi",model:"m",...fields}});
  const long = await post({prompt:"x".repeat(MAX_CONTENT + 1)});
  assert.equal(long.statusCode, 400);
  assert.match(long.json().error, /longer than 65536/);
  assert.equal((await post({version:1,instructions:"x".repeat(MAX_CONTENT)})).statusCode, 400, "with its context the prompt is longer");
  assert.equal(accepted, 0);
  assert.equal((await post({prompt:"x".repeat(MAX_CONTENT)})).statusCode, 201);
});
