import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { registerTaskIntake } from "../src/tasks/intake.js";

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
