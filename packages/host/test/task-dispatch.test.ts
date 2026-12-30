import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskStore } from "../src/tasks/store.js";
import { defaultPolicy } from "../src/tasks/gate.js";
import { parseLaunch } from "../src/tasks/routing.js";

const appToken = "fixture-token-for-tests";
const config = parseLaunch({
  mcpBaseUrl:"http://controller",
  hosts: { a: { url: "http://alpha", token: "admin" }, b: { url: "http://beta", token: "admin" } },
  applications: { app: { defaultProfile: "routine", profiles: { routine: ["a","b"].map(host => ({
    host, agent: "pi", workspace: "demo", cwd: "/tmp/demo", args: ["--model","cheap"],
  })) } } },
}, { app: appToken })!;

test("fallback before create, lost acknowledgement and controller restart preserve one attempt", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "t4-"));
  const file = path.join(dir,"tasks.sqlite");
  let store = new TaskStore(file, undefined, { ...defaultPolicy, cooldownMs: 0 });
  let creates = 0;
  const prompts: unknown[] = [];
  let session: { id: string; idempotencyKey: string; status: string } | undefined;
  const call = async (target: {url: string}, route: string, body?: unknown) => {
    if (target.url === "http://alpha") throw Error("offline");
    if (route === "/health") return { taskMcpVersion:1, bridgeTasks:true, sessionBackend: "tmux", agents: [{name:"pi",available:true,bridge:{adapter:"pi",installed:true,capabilities:["launch","deliver","mcp"]}}] };
    if (route.endsWith("/deliveries")) { prompts.push(body); return { state: "delivered", reason: null }; }
    if (body) {
      creates++;
      const request = body as {idempotencyKey: string; extraArgs: string[]; initialPrompt?: string};
      assert.equal(request.initialPrompt, undefined);
      assert.deepEqual(request.extraArgs, ["--model","cheap"]);
      session = {id:"surviving-pty",status:"running",idempotencyKey:request.idempotencyKey};
      throw Error("reply lost");
    }
    return session ? [session] : [];
  };
  try {
    const task = store.accept("app", {version:1,instructions:"demo"});
    await Promise.all([store.dispatcher(config,call).launch(task.id),store.dispatcher(config,call).launch(task.id)]);
    assert.equal(store.lookup("app",task.id)?.status,"reconciling");
    store.close(); store = new TaskStore(file, undefined, { ...defaultPolicy, cooldownMs: 0 });
    const worker = store.dispatcher(config,call);
    await worker.tick();
    const result = store.lookup("app",task.id)!;
    assert.equal(result.status,"running");
    assert.equal(result.attempts.length,1);
    assert.equal(result.attempts[0]?.session_id,"surviving-pty");
    assert.equal(result.attempts[0]?.host,"b");
    // The prompt follows the recovered session as its first delivery.
    assert.deepEqual(JSON.parse(String((prompts[0] as { content: string }).content)), { instructions:"demo", context:{} });
    assert.equal(store.lookup("app",store.accept("app",{version:1,instructions:"again"}).id)?.status,"failed");
    session!.status="exited"; await worker.tick();
    assert.equal(store.lookup("app",task.id)?.status,"awaiting_result");
    const denied = store.accept("app",{version:1,instructions:"wrong route",execution:{host:"other"}});
    await worker.launch(denied.id);
    assert.match(String(store.lookup("app",denied.id)?.events.at(-1)?.kind), /No permitted/);
    const offline = store.accept("app",{version:1,instructions:"offline",execution:{host:"a"}});
    await worker.launch(offline.id);
    assert.match(String(store.lookup("app",offline.id)?.events.at(-1)?.kind), /unavailable/);
    assert.equal(creates,1);
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("a direct host cannot service a managed PTY and requests cannot supply permissions or argv", async t => {
  const { default: Fastify } = await import("fastify");
  const { registerTaskIntake } = await import("../src/tasks/intake.js");
  const app = Fastify();
  const store = new TaskStore(":memory:");
  t.after(async () => { await app.close(); store.close(); });
  await registerTaskIntake(app, appToken, store);
  for (const fields of [{permissions:{write:false}}, {execution:{args:["--unsafe"]}}, {execution:{cwd:"/etc"}}]) {
    const response = await app.inject({method:"POST",url:"/tasks",headers:{authorization:"Bearer "+appToken},
      payload:{source:"app",harness:"pi",model:"test",version:1,instructions:"fixture",...fields}});
    assert.equal(response.statusCode,400);
  }
  const task = store.accept("app",{version:1,instructions:"fixture"});
  await store.dispatcher(config,async (_target,route) => {
    assert.equal(route,"/health");
    return {sessionBackend:"direct",agents:[{name:"pi",available:true,bridge:{adapter:"pi",installed:true,capabilities:["launch","deliver","mcp"]}}]};
  }).launch(task.id);
  assert.equal(store.lookup("app",task.id)?.status,"failed");
  assert.equal(store.lookup("app",task.id)?.attempts.length,0);
});

test("a tmux host without Bridge task launches holds a task before any create", async () => {
  const store = new TaskStore(":memory:");
  try {
    const task = store.accept("app", {version:1, instructions:"needs a prompt"});
    await store.dispatcher(config, async (_target, route) => {
      assert.equal(route, "/health");
      return {sessionBackend:"tmux", agents:[{name:"pi",available:true}]};
    }).launch(task.id);
    const result = store.lookup("app",task.id);
    assert.equal(result?.status,"failed");
    assert.match(String(result?.events.at(-1)?.kind), /Bridge task launches/);
    assert.equal(result?.attempts.length,0);
  } finally { store.close(); }
});

test("operator worker choice persists and explicit task hosts retain precedence", async()=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),"sw-host-choice-")),file=path.join(dir,"tasks.sqlite");
  let store=new TaskStore(file);
  try{
    assert.equal(store.operator.select(config,"app","b"),true);
    assert.equal(store.operator.select(config,"app","missing"),false);
    store.close();store=new TaskStore(file,undefined,{...defaultPolicy,concurrency:2,cooldownMs:0});
    assert.equal(store.operator.routes(config)[0]?.selectedHost,"b");
    const implicit=store.accept("app",{version:1,instructions:"first"});
    const explicit=store.accept("app",{version:1,instructions:"second",execution:{host:"a"}});
    const worker = store.dispatcher(config,async(target,route,data)=>{
      if(route==="/health")return {taskMcpVersion:1, bridgeTasks:true,sessionBackend:"tmux",agents:[{name:"pi",available:true,bridge:{adapter:"pi",installed:true,capabilities:["launch","deliver","mcp"]}}]};
      return {id:target.url,idempotencyKey:(data as {idempotencyKey:string}).idempotencyKey,status:"running"};
    });
    await worker.launch(implicit.id);
    await worker.launch(explicit.id);
    assert.equal(store.operator.detail(implicit.id)?.attempts[0]?.host,"b");
    assert.equal(store.operator.detail(explicit.id)?.attempts[0]?.host,"a");
    assert.equal(store.operator.select(config,"app",null),true);
    assert.equal(store.operator.routes(config)[0]?.selectedHost,null);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});

test("a bridge-v1 worker gets its prompt as a forwarded delivery, never in the launch body", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "t4b-"));
  const store = new TaskStore(path.join(dir, "tasks.sqlite"), undefined, { ...defaultPolicy, cooldownMs: 0 });
  let session: { id: string; idempotencyKey: string; status: string } | undefined;
  const launches: Record<string, unknown>[] = [];
  const posted: Record<string, unknown>[] = [];
  const call = async (target: { url: string }, route: string, body?: unknown) => {
    if (target.url === "http://alpha") throw Error("offline");
    if (route === "/health") return { taskMcpVersion:1, bridgeTasks:true, sessionBackend: "tmux",
      agents: [{ name: "pi", available: true, bridge:{adapter:"pi",installed:true,capabilities:["launch","deliver","mcp"]} }] };
    if (route === "/sessions" && body) {
      launches.push(body as Record<string, unknown>);
      return session = { id: "pty-b", status: "running", idempotencyKey: (body as { idempotencyKey: string }).idempotencyKey };
    }
    if (route === "/sessions/pty-b/deliveries") {
      posted.push(body as Record<string, unknown>);
      return { id: "d-1", session: "pty-b", mode: "immediate", state: posted.length > 1 ? "delivered" : "uncertain", reason: null, created: 1 };
    }
    return session ? [session] : [];
  };
  try {
    const task = store.accept("app", { version: 1, instructions: "do the thing" });
    const worker = store.dispatcher(config, call);
    await worker.launch(task.id);
    assert.equal(launches.length, 1);
    assert.equal((launches[0]!.taskMcp as { delivery: string }).delivery, "bridge-v1");
    assert.equal(launches[0]!.initialPrompt, undefined);
    await worker.tick();
    assert.equal(posted.length, 1);
    assert.deepEqual(JSON.parse(String(posted[0]!.content)), { instructions: "do the thing", context: {} });
    assert.equal(posted[0]!.mode, "immediate");
    await worker.tick(); // uncertain is retried with the same key until final
    assert.equal(posted.length, 2);
    assert.equal(posted[1]!.idempotencyKey, posted[0]!.idempotencyKey);
    await worker.tick(); // delivered: nothing more to send
    assert.equal(posted.length, 2);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a delivery the worker refuses (409) fails instead of being retried", async () => {
  const { SessionError } = await import("../src/sessions.js");
  const dir = mkdtempSync(path.join(os.tmpdir(), "t4r-"));
  const store = new TaskStore(path.join(dir, "tasks.sqlite"), undefined, { ...defaultPolicy, cooldownMs: 0 });
  let session: { id: string; idempotencyKey: string; status: string } | undefined;
  let posts = 0;
  const call = async (target: { url: string }, route: string, body?: unknown) => {
    if (target.url === "http://alpha") throw Error("offline");
    if (route === "/health") return { taskMcpVersion: 1, bridgeTasks: true, sessionBackend: "tmux",
      agents: [{ name: "pi", available: true, bridge: { adapter: "pi", installed: true, capabilities: ["launch", "deliver", "mcp"] } }] };
    if (route === "/sessions" && body) return session = { id: "pty-r", status: "running", idempotencyKey: (body as { idempotencyKey: string }).idempotencyKey };
    if (route.endsWith("/deliveries")) { posts++; throw new SessionError("Host returned HTTP 409", 409); }
    return session ? [session] : [];
  };
  try {
    const task = store.accept("app", { version: 1, instructions: "refused" });
    const worker = store.dispatcher(config, call);
    await worker.launch(task.id);
    await worker.tick();
    await worker.tick();
    assert.equal(posts, 1);
    const row = new DatabaseSync(path.join(dir, "tasks.sqlite")).prepare("SELECT state,reason FROM deliveries").get();
    assert.equal(row?.state, "failed");
    assert.match(String(row?.reason), /409/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a failed turn the worker reports reads as stalled until the next turn starts", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "t4s-"));
  const store = new TaskStore(path.join(dir, "tasks.sqlite"), undefined, { ...defaultPolicy, cooldownMs: 0 });
  let session: { id: string; idempotencyKey: string; status: string; stall?: unknown } | undefined;
  const call = async (target: { url: string }, route: string, body?: unknown) => {
    if (target.url === "http://alpha") throw Error("offline");
    if (route === "/health") return { taskMcpVersion: 1, bridgeTasks: true, sessionBackend: "tmux",
      agents: [{ name: "pi", available: true, bridge: { adapter: "pi", installed: true, capabilities: ["launch", "deliver", "mcp"] } }] };
    if (route === "/sessions" && body) return session = { id: "pty-s", status: "running", idempotencyKey: (body as { idempotencyKey: string }).idempotencyKey };
    if (route.endsWith("/deliveries")) return { state: "delivered", reason: null };
    return session ? [session] : [];
  };
  try {
    const task = store.accept("app", { version: 1, instructions: "stall" });
    const worker = store.dispatcher(config, call);
    await worker.launch(task.id);
    session!.stall = { stopReason: "rate_limited", message: "429 from provider", at: 5 };
    await worker.tick(); await worker.tick();
    const stalled = store.lookup("app", task.id)!;
    assert.equal(stalled.status, "stalled");
    assert.equal(stalled.events.filter((e: { kind: unknown }) => /Harness stalled \(rate_limited\): 429/.test(String(e.kind))).length, 1);
    delete session!.stall;
    await worker.tick();
    assert.equal(store.lookup("app", task.id)!.status, "running");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a stopped task reads complete with requested_close, also for rows closed before exits were recorded", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "t4x-"));
  const file = path.join(dir, "tasks.sqlite");
  const store = new TaskStore(file, undefined, { ...defaultPolicy, cooldownMs: 0 });
  let session: { id: string; idempotencyKey: string; status: string } | undefined;
  const deleted: string[] = [];
  const call = async (target: { url: string }, route: string, body?: unknown, method?: string) => {
    if (target.url === "http://alpha") throw Error("offline");
    if (route === "/health") return { taskMcpVersion: 1, bridgeTasks: true, sessionBackend: "tmux",
      agents: [{ name: "pi", available: true, bridge: { adapter: "pi", installed: true, capabilities: ["launch", "deliver", "mcp"] } }] };
    if (route === "/sessions" && body) return session = { id: "pty-x", status: "running", idempotencyKey: (body as { idempotencyKey: string }).idempotencyKey };
    if (method === "DELETE") { deleted.push(route); session = undefined; return null; }
    if (route.endsWith("/deliveries")) return { state: "delivered", reason: null };
    return session ? [session] : [];
  };
  try {
    const task = store.accept("app", { version: 1, instructions: "stop me" });
    const worker = store.dispatcher(config, call);
    await worker.launch(task.id);
    assert.equal(store.lookup("app", task.id)!.execution.status, "open");
    assert.equal(store.stop("app", task.id), true);
    await worker.tick(); // sends DELETE
    await worker.tick(); // observes it gone
    assert.deepEqual(deleted, ["/sessions/pty-x"]);
    const done = store.lookup("app", task.id)!.execution;
    assert.equal(done.status, "complete");
    assert.equal(done.reason, "requested_close");
    assert.ok(done.endedAt);
    // The operator detail carries the lifecycle the history tab shows.
    const detail = store.operator.detail(task.id)!;
    const attempt = detail.attempts[0] as { host: string; sessionId: string; createdAt: number; endedAt: number; exitReason: string; error: unknown; stall: unknown };
    assert.equal(attempt.sessionId, "pty-x");
    assert.ok(attempt.createdAt > 0 && attempt.endedAt >= attempt.createdAt);
    assert.equal(attempt.exitReason, "requested_close");
    assert.equal(attempt.error, null);
    assert.equal(attempt.stall, null);
    assert.equal(detail.stop?.acknowledged, true);
    assert.ok(detail.stop?.sentAt);
    assert.equal(store.execution(task.id, detail.raw).status, "complete");
    new DatabaseSync(file).prepare("UPDATE task_attempts SET ended_at=NULL,exit_reason=NULL").run();
    const old = store.lookup("app", task.id)!.execution;
    assert.equal(old.status, "complete");
    assert.equal(old.reason, "requested_close");
    assert.equal(old.endedAt, null);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a Pi task with a tool list needs toolPolicy on the worker's adapter", async () => {
  const { parseLaunchRequest } = await import("../src/tasks/launch-request.js");
  for (const [caps, launches] of [[["launch", "deliver", "mcp"], 0], [["launch", "deliver", "mcp", "toolPolicy"], 1]] as const) {
    const store = new TaskStore(":memory:");
    let created = 0;
    try {
      const task = store.accept("app", parseLaunchRequest({ harness: "pi", prompt: "x", tools: ["get_task"], idempotencyKey: "pi-tools" })!);
      await store.dispatcher(config, async (target, route, body) => {
        if (target.url === "http://alpha") throw Error("offline");
        if (route === "/health") return { taskMcpVersion: 1, bridgeTasks: true, sessionBackend: "tmux", agents: [{ name: "pi", available: true, bridge: { adapter: "pi", installed: true, capabilities: caps } }] };
        if (route === "/sessions" && body) { created++; return { id: "p", status: "running", idempotencyKey: (body as { idempotencyKey: string }).idempotencyKey }; }
        return { state: "delivered", reason: null };
      }).launch(task.id);
      assert.equal(created, launches);
    } finally { store.close(); }
  }
});

test("a worker without bridgeTasks, or whose adapter cannot deliver, gets no task", async () => {
  for (const health of [
    { taskMcpVersion: 1, sessionBackend: "tmux", agents: [{ name: "pi", available: true, bridge: { adapter: "pi", installed: true, capabilities: ["launch", "deliver", "mcp"] } }] },
    { taskMcpVersion: 1, bridgeTasks: true, sessionBackend: "tmux", agents: [{ name: "pi", available: true, bridge: { adapter: "pi", installed: true, capabilities: ["launch", "mcp"] } }] },
    { taskMcpVersion: 1, bridgeTasks: true, sessionBackend: "tmux", agents: [{ name: "pi", available: true, bridge: { adapter: "pi", installed: false, capabilities: ["launch", "deliver", "mcp"] } }] },
  ]) {
    const store = new TaskStore(":memory:");
    try {
      const task = store.accept("app", { version: 1, instructions: "held" });
      await store.dispatcher(config, async (target, route, body) => {
        if (target.url === "http://alpha") throw Error("offline");
        assert.equal(body, undefined, "no create");
        assert.equal(route, "/health");
        return health;
      }).launch(task.id);
      assert.equal(store.lookup("app", task.id)?.attempts.length, 0);
    } finally { store.close(); }
  }
});

test("execution view v2: open, complete with evidence, error with cause, unknown while reconciling", async () => {
  const { SessionError } = await import("../src/sessions.js");
  const dir = mkdtempSync(path.join(os.tmpdir(), "t7-"));
  const store = new TaskStore(path.join(dir, "tasks.sqlite"), undefined, { ...defaultPolicy, cooldownMs: 0 });
  let session: { id: string; idempotencyKey: string; status: string; exitCode?: number | null } | undefined;
  let refuse = false, lose = false;
  const call = async (target: { url: string }, route: string, body?: unknown) => {
    if (target.url === "http://alpha") throw Error("offline");
    if (route === "/health") return { taskMcpVersion:1, bridgeTasks:true, sessionBackend: "tmux", agents: [{ name: "pi", available: true, bridge:{adapter:"pi",installed:true,capabilities:["launch","deliver","mcp"]} }] };
    if (route === "/sessions" && body) {
      if (refuse) throw new SessionError("cwd does not exist", 400);
      session = { id: "pty-7", status: "running", idempotencyKey: (body as { idempotencyKey: string }).idempotencyKey };
      if (lose) throw Error("reply lost");
      return session;
    }
    if (route.startsWith("/managed-exits/")) return session;
    return session && session.status === "running" ? [session] : [];
  };
  try {
    const worker = store.dispatcher(config, call);
    const task = store.accept("app", { version: 1, instructions: "v2" });
    assert.equal(store.lookup("app", task.id)!.execution.status, "pending");
    await worker.launch(task.id);
    assert.deepEqual([store.lookup("app", task.id)!.execution.status, store.lookup("app", task.id)!.execution.sessionId], ["open", "pty-7"]);
    session!.status = "exited"; session!.exitCode = 3;
    await worker.tick();
    const done = store.lookup("app", task.id)!;
    assert.equal(done.status, "awaiting_result", "v1 is unchanged");
    assert.equal(done.execution.status, "complete");
    assert.equal(done.execution.reason, "exited");
    assert.equal(done.execution.exitCode, 3);
    assert.ok(done.execution.endedAt);

    refuse = true;
    const refused = store.accept("app", { version: 1, instructions: "refused" });
    await worker.launch(refused.id);
    const err = store.lookup("app", refused.id)!.execution;
    assert.equal(err.status, "error");
    assert.equal((err.error as { code: string }).code, "spawn_refused");

    const denied = store.accept("app", { version: 1, instructions: "denied", execution: { host: "other" } });
    await worker.launch(denied.id);
    assert.equal((store.lookup("app", denied.id)!.execution.error as { code: string }).code, "not_launched");

    refuse = false; lose = true; session = undefined;
    const lost = store.accept("app", { version: 1, instructions: "lost" });
    await worker.launch(lost.id);
    assert.equal(store.lookup("app", lost.id)!.execution.status, "unknown", "a lost reply is never a closure");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a sandboxed task goes only to a worker that lists the profile, and a failed sandbox fails the task", async () => {
  const { parseLaunchRequest } = await import("../src/tasks/launch-request.js");
  const { SessionError } = await import("../src/sessions.js");
  assert.equal(parseLaunchRequest({ harness: "pi", sandbox: "no spaces" }), undefined);
  const agents = [{ name: "pi", available: true, bridge: { adapter: "pi", installed: true, capabilities: ["launch", "deliver", "mcp"] } }];
  for (const [sandboxes, mode] of [[undefined, "none"], [["other"], "none"], [["box"], "refused"], [["box"], "fails"]] as const) {
    const store = new TaskStore(":memory:");
    let sent: Record<string, unknown> | undefined;
    let session: Record<string, unknown> | undefined;
    try {
      const task = store.accept("app", parseLaunchRequest({ harness: "pi", prompt: "x", sandbox: "box" })!);
      const worker = store.dispatcher(config, async (target, route, body) => {
        if (target.url === "http://alpha") throw Error("offline");
        if (route === "/health") return { taskMcpVersion: 1, bridgeTasks: true, sessionBackend: "tmux", agents, ...(sandboxes && { sandboxes }) };
        if (route === "/sessions" && body) {
          sent = body as Record<string, unknown>;
          if (mode === "refused") throw new SessionError("Host returned HTTP 400: No sandbox: x", 400);
          return session = { id: "p", status: "running", idempotencyKey: sent.idempotencyKey };
        }
        if (route.endsWith("/deliveries")) return { state: "queued", reason: null };
        return session ? [session] : [];
      });
      await worker.launch(task.id);
      if (mode === "none") {
        assert.equal(sent, undefined, "never sent without its sandbox");
        assert.match(String(store.lookup("app", task.id)!.events.at(-1)?.kind), /in the sandbox box/);
      } else assert.equal(sent!.sandbox, "box");
      if (mode === "fails") Object.assign(session!, { status: "exited", exitCode: 1, failure: "No model: sign in" });
      await worker.tick();
      const seen = store.lookup("app", task.id)!;
      assert.equal(seen.status, "failed");
      assert.equal(seen.execution.status, "error");
      const error = seen.execution.error as unknown as { code: string; message: string };
      if (mode === "refused") assert.match(error.message, /No sandbox: x/);
      if (mode === "fails") assert.deepEqual(error, { code: "sandbox_failed", message: "No model: sign in" });
    } finally { store.close(); }
  }
});

test("an attempt never exists without its prompt: both are stored in one step, before the launch", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "t4-prompt-"));
  const file = path.join(dir, "tasks.sqlite");
  const store = new TaskStore(file, undefined, { ...defaultPolicy, cooldownMs: 0 });
  const other = new DatabaseSync(file);
  const count = (table: string) => Number(other.prepare(`SELECT count(*) n FROM ${table}`).get()!.n);
  try {
    // Without room for the prompt the claim itself must fail and leave nothing behind.
    other.exec("CREATE TRIGGER refuse BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT,'no prompt'); END");
    const task = store.accept("app", { version: 1, instructions: "demo" });
    let creates = 0;
    const worker = store.dispatcher(config, async (_target: { url: string }, route: string) => {
      if (route === "/health") return { taskMcpVersion: 1, bridgeTasks: true, sessionBackend: "tmux", agents: [{ name: "pi", available: true, bridge: { adapter: "pi", installed: true, capabilities: ["launch", "deliver", "mcp"] } }] };
      creates++;
      return [];
    });
    await assert.rejects(worker.launch(task.id), /no prompt/);
    assert.deepEqual([count("task_attempts"), count("deliveries"), creates], [0, 0, 0]);
  } finally { other.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});
