import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { TaskStore } from "../src/tasks/store.js";
import { defaultPolicy } from "../src/tasks/gate.js";
import { registerTaskIntake } from "../src/tasks/intake.js";

function attachWorker(store:TaskStore) {
  store.dispatcher({
    hosts:{local:{url:"http://localhost",token:"fixture"}}, applications:{},
    genericWorker:{host:"local",cwd:"/tmp",agents:()=>["pi"],reservedSources:[]}
  }, async (_target,route,body) => route === "/health"
    ? {taskMcpVersion:1, bridgeTasks:true,sessionBackend:"tmux",agents:[{name:"pi",available:true,bridge:{adapter:"pi",installed:true,capabilities:["launch","deliver","mcp"]}}]}
    : {id:"pty-"+(body as {idempotencyKey:string}).idempotencyKey, status:"running",idempotencyKey:(body as {idempotencyKey:string}).idempotencyKey});
}

test("intake audits each HTTP request and reserves capacity before calling JEV", async t => {
  let calls = 0;
  const store = new TaskStore(":memory:", "fixture", defaultPolicy, async () => {
    calls++;
    return Response.json({ model: "fixture-version", answers: { launch: { type: "noul", noul: 0.1 } } });
  });
  const app = Fastify();
  attachWorker(store);
  await registerTaskIntake(app, "shared", store);
  t.after(async () => { await app.close(); await store.gate.drain(); store.close(); });
  const post = (token: string, instructions: string, key: string) => app.inject({
    method: "POST", url: "/tasks", headers: { authorization: token === "invalid" ? "Bearer invalid" : "Bearer shared" },
    payload: { source:token, harness:"pi",model:"test",prompt:instructions,idempotencyKey:key },
  });
  await post("one", "draft", "a");
  store.gate.setEnabled(true);
  await post("one", "draft", "a");
  await post("one", "changed", "a");
  const busy = await post("one", "second", "b");
  assert.equal(busy.statusCode,429);
  assert.equal(busy.json().reason,"Application concurrency limit reached");
  assert.equal(Number(busy.headers["retry-after"]),busy.json().retryAfterSeconds);
  assert.ok(busy.json().retryAfterSeconds >= 29 && busy.json().retryAfterSeconds <= 30);
  await post("two", "check logs", "a");
  await store.gate.drain();
  const cooldown = await post("two", "again", "b");
  assert.equal(cooldown.json().reason,"Application cooldown is active");
  assert.ok(Number(cooldown.headers["retry-after"]) > 0);
  await post("invalid", "secret", "x");
  assert.equal(calls, 1);
  const rows = store.gate.list().reverse();
  assert.deepEqual(rows.map(r => r.http_status), [201,409,409,429,403,429,401]);
  for (const [i, pattern] of [/JEV off/, /Duplicate/, /different content/, /concurrency/, /below threshold/, /cooldown/].entries()) {
    assert.match(String(rows[i]?.reason), pattern);
  }
  assert.equal(store.gate.detail(Number(rows[6]?.id))?.request, null);
  assert.equal((store.gate.detail(Number(rows[4]?.id))?.jev_response as any).body.model, "fixture-version");
});

test("JEV approval expires and a provider error rejects the launch", async () => {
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
    assert.equal(store.lookup("beta", failed.id)?.status, "failed");
    assert.match(String(store.gate.list()[0]?.reason), /transport unavailable/);
  } finally { store.close(); }
  const short = new TaskStore(":memory:", undefined, { ...defaultPolicy, deadlineMs: 1 });
  try {
    const task = short.accept("alpha", { version: 1, instructions: "expires" });
    await new Promise(resolve => setTimeout(resolve, 8));
    assert.equal(short.lookup("alpha", task.id)?.status, "failed");
    assert.match(String(short.gate.list()[0]?.reason), /JEV off.*deadline expired/);
  } finally { short.close(); }
});

test("external IDs reject duplicate HTTP submissions per application before launch", async t => {
  const app = Fastify();
  const store = new TaskStore(":memory:",undefined,{...defaultPolicy,concurrency:3,cooldownMs:0});
  attachWorker(store);
  await registerTaskIntake(app, "shared",store);
  t.after(async()=>{await app.close(); await store.gate.drain(); store.close();});
  const post=(token:string,payload:Record<string, unknown>)=>app.inject({
    method:"POST",url:"/tasks",headers:{authorization:"Bearer shared"},payload:{...payload,source:token==="one"?"first":"second",model:"test"}});
  const payload={id:"stage-001",prompt:"Check the input",harness:"pi"};
  const first=await post("one",payload);
  assert.equal(first.statusCode,201);
  const taskId=first.json().id;
  for (const body of [payload,{...payload,prompt:"Changed"}]) {
    const conflict=await post("one",body);
    assert.equal(conflict.statusCode,409);
    assert.deepEqual(conflict.json().detail,{taskId,externalId:payload.id,sessionId:first.json().sessionId});
  }
  const keyed={...payload,id:"origin-id",idempotencyKey:"same-work"};
  const keyedTask=(await post("one",keyed)).json();
  const keyedId=keyedTask.id;
  const reusedKey=await post("one",{...keyed,id:"new-id"});
  assert.equal(reusedKey.statusCode,409);
  assert.deepEqual(reusedKey.json().detail,{taskId:keyedId,externalId:"origin-id",sessionId:keyedTask.sessionId});
  assert.equal(store.lookup("first",taskId)?.externalId,payload.id);
  const second=await post("two",payload);
  assert.equal(second.statusCode,201);
  assert.notEqual(second.json().id,taskId);
  assert.equal((await post("one",{...payload,id:" "})).statusCode,400);
});

test("a refused request releases its identifiers and never launches in the background", async t => {
  const store = new TaskStore(":memory:",undefined,{...defaultPolicy,cooldownMs:0});
  const cfg = {hosts:{local:{url:"http://localhost",token:"fixture"}}, applications:{},
    genericWorker:{host:"local",cwd:"/tmp",agents:()=>["pi"],reservedSources:[]}};
  let creates = 0;
  let session: {id:string;status:string;idempotencyKey:string} | undefined;
  const worker = store.dispatcher(cfg,async (_target,route,body)=>{
    if (route === "/health") return {taskMcpVersion:1, bridgeTasks:true,sessionBackend:"tmux",agents:[{name:"pi",available:true,bridge:{adapter:"pi",installed:true,capabilities:["launch","deliver","mcp"]}}]};
    if (!body) return session ? [session] : [];
    return session = {id:"pty-"+(++creates),status:"running",idempotencyKey:(body as {idempotencyKey:string}).idempotencyKey};
  });
  const app = Fastify();
  await registerTaskIntake(app,"secret",store,cfg);
  t.after(async()=>{await app.close();store.close();});
  const post = (id:string) => app.inject({method:"POST",url:"/tasks",headers:{authorization:"Bearer secret"},
    payload:{source:"app",harness:"pi",model:"test",id,idempotencyKey:id}});
  assert.equal((await post("first")).json().sessionId,"pty-1");
  const rejection = await post("second");
  assert.equal(rejection.statusCode,429);
  assert.equal(rejection.headers["retry-after"],"5");
  assert.equal(store.lookup("app",rejection.json().id)?.externalId,"second");
  session!.status = "exited";
  await worker.tick();
  assert.equal(creates,1);
  assert.equal(store.lookup("app",rejection.json().id)?.status,"failed");
  const retry = await post("second");
  assert.equal(retry.statusCode,201);
  assert.equal(retry.json().sessionId,"pty-2");
  assert.equal((await post("second")).statusCode,409);
});
