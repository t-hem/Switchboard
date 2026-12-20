import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { TaskStore } from "../src/tasks/store.js";
import { registerTaskIntake } from "../src/tasks/intake.js";
import type { TaskLaunch } from "../src/tasks/routing.js";
import type { Binding } from "../src/tasks/result-mcp.js";
test("managed chat receipts survive disconnection, lost acknowledgements and restart", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sw-delivery-")),
    file = path.join(dir, "tasks.sqlite");
  let store = new TaskStore(file),
    app = Fastify(),
    key = "",
    token = "",
    up = true,
    exited = false;
  const cfg: TaskLaunch = {
    hosts: { worker: { url: "http://localhost", token: "host" } },
    mcpBaseUrl: "http://localhost",
    applications: {
      jobs: {
        defaultProfile: "p",
        profiles: { p: [{ host: "worker", agent: "pi", cwd: dir, workspace: "w" }] },
        deliveryCallers: ["discord"],
      },
      discord: { defaultProfile: "p", profiles: {}, allowDeliveryInterrupt: true },
    },
  };
  const apps = { jobs: "jobs-secret", discord: "discord-secret", other: "other-secret" };
  async function register() {
    store.deliveries.registerAdapter(app, cfg);
    await registerTaskIntake(app, "shared", store, cfg);
  }
  async function tick(task?:string) {
    const worker = store
      .dispatcher(cfg, async (_host, route, data) => {
        if (!up) throw Error("disconnected");
        if (route === "/health")
          return {
            taskMcpVersion: 1,
            piDeliveryVersion: 1,
            agents: [{ name: "pi", promptHarness: "pi", available: true }],
            sessionBackend: "tmux",
          };
        if (data) {
          const x = data as { idempotencyKey: string; taskMcp: Binding };
          key = x.idempotencyKey;
          token = x.taskMcp.token;
          assert.equal(x.taskMcp.delivery, "pi-v1");
        }
        const session = { id: "pty", status: exited ? "exited" : "running", idempotencyKey: key };
        return data ? session : [session];
      });
    if (task) await worker.launch(task);
    else await worker.tick();
  }
  try {
    await register();
    const { id } = store.accept("jobs", { version: 1, instructions: "test" });
    await tick(id);
    const route = "/tasks/" + id + "/sessions/pty/deliveries";
    const headers=(auth:string)=>{
      const source=Object.entries(apps).find(([,token])=>token===auth)?.[0];
      return source ? {"authorization":"Bearer shared","x-switchboard-source":source} : {authorization:"Bearer "+auth};
    };
    const post = (url: string, auth: string, payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url, headers: headers(auth), payload });
    const get = (id: string, auth = apps.jobs) =>
      app.inject({ method: "GET", url: route + "/" + id, headers: headers(auth) });
    const claim = (idle: boolean) => post("/task-delivery/claim", token, { idle });
    const body = { mode: "active", idempotencyKey: "active-1", content: "/quit\n\u001b snow 雪" };
    assert.equal((await post(route, apps.other, body)).statusCode, 404);
    assert.equal(
      (await post(route, apps.jobs, { ...body, mode: "immediate", interrupt: true })).statusCode,
      403,
    );
    assert.equal((await post(route, token, body)).statusCode, 401);
    const first = (await post(route, apps.jobs, body)).json();
    assert.equal(first.state, "queued");
    assert.equal((await post(route, apps.jobs, body)).json().id, first.id);
    assert.equal((await post(route, apps.jobs, { ...body, content: "changed" })).statusCode, 409);
    assert.equal((await post("/task-delivery/claim", apps.jobs, { idle: true })).statusCode, 401);
    assert.equal((await claim(false)).statusCode, 204);
    const interrupt = (
      await post(route, apps.discord, { ...body, mode: "immediate", interrupt: true })
    ).json();
    assert.equal((await get(interrupt.id)).statusCode, 404);
    let claimed = (await claim(false)).json();
    assert.equal(claimed.id, interrupt.id);
    const ack = (c: typeof claimed, outcome: string) =>
      post("/task-delivery/ack", token, { id: c.id, receipt: c.receipt, outcome });
    assert.equal((await ack(claimed, "deferred")).statusCode, 204);
    const old = claimed;
    claimed = (await claim(false)).json();
    assert.equal((await ack(old, "delivered")).statusCode, 409);
    assert.equal((await ack(claimed, "delivered")).statusCode, 204);
    assert.equal((await ack(claimed, "delivered")).statusCode, 204);
    assert.equal((await get(interrupt.id, apps.discord)).json().state, "delivered");
    up = false;
    await tick();
    assert.equal((await claim(true)).statusCode, 204);
    await app.close();
    store.close();
    app = Fastify();
    store = new TaskStore(file);
    await register();
    assert.equal((await get(first.id)).json().state, "queued");
    up = true;
    await tick();
    const lost = (await claim(true)).json();
    assert.equal(lost.content, body.content);
    await app.close();
    store.close();
    app = Fastify();
    store = new TaskStore(file);
    await register();
    assert.equal((await claim(true)).statusCode, 204);
    assert.equal((await post(route, apps.jobs, body)).json().state, "uncertain");
    assert.equal((await ack(lost, "delivered")).statusCode, 204);
    const approval = store.mcp.approvals.request(id, key, { question: "Proceed?" });
    assert.ok(store.mcp.approvals.decide(String(approval.id), "denied"));
    await tick();
    const decision = (await claim(true)).json();
    assert.match(decision.content, /denied/);
    assert.equal(decision.interrupt, false);
    const final = (await post(route, apps.jobs, { ...body, idempotencyKey: "final" })).json();
    exited = true;
    await tick();
    assert.equal((await get(final.id)).json().state, "failed");
    assert.equal(
      (await post(route, apps.jobs, { ...body, idempotencyKey: "closed" })).json().state,
      "failed",
    );
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Pi rechecks readiness after claim and steers only explicitly interruptible messages", async () => {
  const { registerPiDelivery } = await import("../src/tasks/pi-delivery.js");
  const { EventEmitter } = await import("node:events");
  const { setTimeout: delay } = await import("node:timers/promises");
  const events = new EventEmitter(),
    fixture = Fastify(),
    acks: string[] = [];
  let idle = true,
    draft = "unsent human input",
    claims = 0,
    writes = 0;
  fixture.post("/task-delivery/claim", async (req, reply) => {
    claims++;
    if (claims === 1) {
      assert.deepEqual(req.body, { idle: true });
      idle = false;
      return { id: "one", receipt: "discarded", interrupt: false, content: "active" };
    }
    if (claims === 2) {
      assert.deepEqual(req.body, { idle: false });
      return { id: "two", receipt: "steering", interrupt: true, content: "urgent" };
    }
    return reply.code(204).send();
  });
  fixture.post("/task-delivery/ack", async (req, reply) => {
    const { outcome, receipt } = req.body as { outcome: string; receipt: string };
    acks.push(outcome + ":" + receipt);
    if (acks.length === 2) return reply.code(503).send();
    return reply.code(204).send();
  });
  try {
    const url = await fixture.listen({ port: 0, host: "127.0.0.1" });
    registerPiDelivery(
      {
        on: events.on.bind(events),
        sendMessage(message, options) {
          writes++;
          assert.equal(message.content, "urgent");
          assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
          events.emit("message_end", { message: { role: "custom", ...message } });
        },
      },
      url,
      "fixture",
      10,
    );
    events.emit(
      "session_start",
      { reason: "startup" },
      { isIdle: () => idle, hasPendingMessages: () => false, ui: { getEditorText: () => draft } },
    );
    await delay(50);
    assert.equal(claims, 0);
    events.emit("ui_prompt_start");
    draft = "";
    await delay(50);
    assert.equal(claims, 0);
    events.emit("ui_prompt_end");
    const deadline = Date.now() + 3000;
    while (acks.length < 3 && Date.now() < deadline) await delay(10);
    assert.deepEqual(acks, ["deferred:discarded", "delivered:steering", "delivered:steering"]);
    assert.equal(writes, 1);
  } finally {
    events.emit("session_shutdown", { reason: "quit" });
    await fixture.close();
  }
});

test("a harness stall reports stalled with its reason until the next run starts", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sw-stall-")),
    store = new TaskStore(path.join(dir, "tasks.sqlite")),
    app = Fastify();
  let key = "", token = "";
  const cfg: TaskLaunch = {
    hosts: { worker: { url: "http://localhost", token: "host" } },
    mcpBaseUrl: "http://localhost",
    applications: { jobs: { defaultProfile: "p", profiles: { p: [{ host: "worker", agent: "pi", cwd: dir, workspace: "w" }] } } },
  };
  try {
    store.deliveries.registerAdapter(app, cfg);
    await registerTaskIntake(app, "shared", store, cfg);
    const { id } = store.accept("jobs", { version: 1, instructions: "test", deduplication_key: "k1" });
    await store.dispatcher(cfg, async (_host, route, data) => {
      if (route === "/health")
        return { taskMcpVersion: 1, piDeliveryVersion: 1, agents: [{ name: "pi", promptHarness: "pi", available: true }], sessionBackend: "tmux" };
      if (data) ({ idempotencyKey: key, taskMcp: { token } } = data as { idempotencyKey: string; taskMcp: Binding });
      return { id: "pty", status: "running", idempotencyKey: key };
    }).launch(id);
    const caller = { authorization: "Bearer shared", "x-switchboard-source": "jobs" };
    const read = async () => (await app.inject({ method: "GET", url: "/tasks/" + id, headers: caller })).json();
    const receipt = async () => (await app.inject({ method: "GET", url: "/task-receipts/k1", headers: caller })).json();
    const turn = (payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: "/task-delivery/turn", headers: { authorization: "Bearer " + token }, payload });
    assert.equal((await read()).status, "running");
    assert.equal((await read()).stall, null);
    assert.equal((await turn({ stopReason: 7 })).statusCode, 400);
    assert.equal((await turn({ stopReason: "error", message: "Upstream error: please try again" })).statusCode, 204);
    const stalled = await read();
    assert.equal(stalled.status, "stalled");
    assert.equal(stalled.stall.stopReason, "error");
    assert.equal(stalled.stall.message, "Upstream error: please try again");
    assert.match(stalled.events.at(-1).kind, /^Harness stalled \(error\): Upstream error/);
    assert.equal((await receipt()).status, "stalled");
    assert.equal(store.operator.detail(id)!.status, "stalled");
    assert.equal((await turn({ stopReason: null })).statusCode, 204);
    assert.equal((await read()).status, "running");
    assert.equal((await receipt()).status, "running");
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Pi reports a settled model error once, and clears it when the next run starts", async () => {
  const { registerPiDelivery } = await import("../src/tasks/pi-delivery.js");
  const { EventEmitter } = await import("node:events");
  const { setTimeout: delay } = await import("node:timers/promises");
  const events = new EventEmitter(), fixture = Fastify(), turns: unknown[] = [];
  fixture.post("/task-delivery/turn", async (req, reply) => { turns.push(req.body); return reply.code(204).send(); });
  fixture.post("/task-delivery/claim", async (_req, reply) => reply.code(204).send());
  const error = { role: "assistant", stopReason: "error", errorMessage: "Upstream error" };
  try {
    const url = await fixture.listen({ port: 0, host: "127.0.0.1" });
    registerPiDelivery({ on: events.on.bind(events), sendMessage: () => undefined }, url, "fixture", 10);
    events.emit("session_start", { reason: "startup" }, { isIdle: () => true, hasPendingMessages: () => false, ui: { getEditorText: () => "" } });
    // Pi retried on its own: the error never settled.
    events.emit("agent_start");
    events.emit("agent_end", { messages: [error] });
    events.emit("agent_start");
    events.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
    events.emit("agent_settled", { aborted: false });
    // An Escape abort is the operator's choice, not a stall.
    events.emit("agent_start");
    events.emit("agent_end", { messages: [error] });
    events.emit("agent_settled", { aborted: true });
    await delay(50);
    assert.deepEqual(turns, []);
    events.emit("agent_start");
    events.emit("agent_end", { messages: [error] });
    events.emit("agent_settled", { aborted: false });
    await delay(50);
    events.emit("agent_start");
    await delay(50);
    assert.deepEqual(turns, [{ stopReason: "error", message: "Upstream error" }, { stopReason: null }]);
  } finally {
    events.emit("session_shutdown", { reason: "quit" });
    await fixture.close();
  }
});
