import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import Fastify from "fastify";
import { TaskCallbacks } from "../src/tasks/callbacks.js";
import { TaskStore } from "../src/tasks/store.js";
import { parseLaunch } from "../src/tasks/routing.js";
import { defaultPolicy } from "../src/tasks/gate.js";

test("shared tools preserve approval decisions, gated lineage and application-specific destinations", async () => {
  const temp = mkdtempSync(path.join(tmpdir(), "sw-workflow-")),
    file = path.join(temp, "tasks.sqlite");
  const app = Fastify(),
    fixture = Fastify();
  let store = new TaskStore(file, undefined, { ...defaultPolicy, cooldownMs: 0 }),
    notifyCount = 0;
  fixture.post("/context", async (req) => {
    assert.equal(req.headers.authorization, "Bearer local-key");
    return req.body;
  });
  fixture.post("/owner", async (req) => {
    notifyCount++;
    assert.deepEqual(req.body, { content: "check this", allowed_mentions: { parse: [] } });
    return {};
  });
  const url = await fixture.listen({ port: 0, host: "127.0.0.1" });
  const option = { host: "w", cwd: temp, workspace: "ws", agent: "pi" };
  const config = parseLaunch(
    {
      mcpBaseUrl: url,
      hosts: { w: { url, token: "host" } },
      applications: {
        app: {
          defaultProfile: "cheap",
          profiles: { cheap: [option], strong: [option] },
          integrations: {
            context: { url: url + "/context", token: "local-key" },
            ownerWebhook: url + "/owner",
          },
        },
      },
    },
    { app: "app-key" },
  )!;
  try {
    store.mcp.register(app, config);
    const { id } = store.accept("app", {
      version: 1,
      instructions: "investigate",
      context: { trace: "123" },
    });
    let token = "",
      key = "",
      running = true;
    const worker = store.dispatcher(config, async (_target, route, data) => {
      if (route === "/health")
        return {
          taskMcpVersion: 1,
          sessionBackend: "tmux",
          agents: [{ name: "pi", available: true, promptHarness: "pi" }],
        };
      if (data) {
        const input = data as { idempotencyKey: string; taskMcp: { token: string } };
        key = input.idempotencyKey;
        token = input.taskMcp.token;
      }
      const session = { id: "pty", status: running ? "running" : "exited", idempotencyKey: key };
      return data ? session : [session];
    });
    await worker.tick();
    const call = async (name: string, args: unknown) =>
      (
        await app.inject({
          method: "POST",
          url: "/task-mcp/switchboard",
          headers: { authorization: "Bearer " + token },
          payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        })
      ).json();
    const args = { instructions: "look further", context: { observed: 42 }, key: "retry" };
    for (const [tool, kind] of [
      ["request_task", "child"],
      ["request_escalation", "escalation"],
    ]) {
      const input = { ...args, profile: "strong" };
      const result = await call(tool!, input),
        childId = result.result.structuredContent.taskId;
      assert.equal((await call(tool!, input)).result.structuredContent.taskId, childId);
      assert.ok((await call(tool!, { ...input, instructions: "different" })).error);
      const child = store.lookup("app", childId)!;
      assert.equal(child.status, "held");
      assert.ok(child.events.some((e) => String(e.kind).includes("concurrency")));
      assert.equal(child.parent?.parent, id);
      assert.equal(child.parent?.kind, kind);
      assert.equal(child.attempts.length, 0);
      assert.equal(store.lookup("other", childId), null);
      assert.deepEqual((child.request as { context: unknown }).context, {
        parentTaskId: id,
        parentInstructions: "investigate",
        parentContext: { trace: "123" },
        handoff: { observed: 42 },
      });
    }
    assert.ok((await call("request_escalation", { ...args, profile: "unknown" })).error);
    const context = (await call("get_task_context", { query: "next" })).result.structuredContent.context;
    assert.deepEqual(context, { taskId: id, attemptId: key, query: "next" });
    assert.ok((await call("get_task_context", { url, query: "next" })).error);
    const notification = { key: "owner-1", message: "check this" };
    for (let i = 0; i < 2; i++)
      assert.equal((await call("notify_owner", notification)).result.structuredContent.state, "sent");
    assert.equal(notifyCount, 1);
    const question = { question: "Continue?" };
    const approval = (await call("request_approval", question)).result.structuredContent.id;
    await worker.tick();
    assert.equal(store.lookup("app", id)?.status, "paused");
    assert.ok((await call("report_result", { findings: "premature" })).error);
    assert.ok((await call("notify_owner", notification)).error);
    running = false;
    await worker.tick();
    assert.equal(store.lookup("app", id)?.status, "paused");
    assert.equal(store.mcp.approvals.decide(approval, "denied"), true);
    assert.equal(store.mcp.approvals.decide(approval, "approved"), false);
    assert.equal((await call("request_approval", question)).result.structuredContent.decision, "denied");
    assert.equal(store.lookup("app", id)?.status, "awaiting_result");
    store.gate.setEnabled(true);
    const gated = (await call("request_escalation", { ...args, key: "jev", profile: "strong" })).result
      .structuredContent.taskId;
    await store.gate.drain();
    assert.equal(store.lookup("app", gated)?.status, "held");
    assert.ok(store.lookup("app", gated)?.events.some((e) => String(e.kind).includes("JEV unavailable")));
    store.gate.setEnabled(false);
    const permitted = (await call("request_task", { ...args, key: "capacity-now-free" })).result
      .structuredContent.taskId;
    running = true;
    await worker.tick();
    assert.equal(store.lookup("app", permitted)?.status, "running");
    await app.close();
    store.close();
    store = new TaskStore(file);
    assert.equal(store.lookup("app", id)?.approvals[0]?.decision, "denied");
    assert.equal(store.lookup("app", id)?.relatedTasks.length, 4);
  } finally {
    await app.close();
    store.close();
    await fixture.close();
    rmSync(temp, { force: true, recursive: true });
  }
});

test("callback retry signs the same event after restart and exhausts its budget", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sw-outbox-")),
    file = path.join(dir, "events.sqlite");
  let db = new DatabaseSync(file);
  const fixture = Fastify(),
    secret = "a-local-test-signing-secret";
  const received: string[] = [];
  fixture.post("/callback", async (req, reply) => {
    const body = JSON.stringify(req.body);
    assert.equal(
      req.headers["x-switchboard-signature"],
      "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
    );
    received.push(body);
    return reply.code(JSON.parse(body).event === "finished" ? 204 : 503).send();
  });
  try {
    const url = await fixture.listen({ port: 0, host: "127.0.0.1" });
    db.exec(
      "CREATE TABLE tasks(id TEXT,source TEXT); CREATE TABLE task_events(task_id TEXT,at INTEGER,kind TEXT)",
    );
    const config = {
      hosts: {},
      applications: {
        app: {
          defaultProfile: "p",
          profiles: {},
          integrations: { callback: { url: url + "/callback", secret } },
        },
      },
    };
    let callbacks = new TaskCallbacks(db, config);
    db.exec(
      "INSERT INTO tasks VALUES('a','app'),('b','other'); INSERT INTO task_events VALUES('a',1,'accepted'),('b',2,'accepted')",
    );
    await callbacks.tick();
    db.close();
    db = new DatabaseSync(file);
    callbacks = new TaskCallbacks(db, config);
    for (let i = 0; i < 6; i++) {
      db.exec("UPDATE task_callbacks SET due=0");
      await callbacks.tick();
    }
    assert.equal(received.length, 5);
    assert.equal(new Set(received).size, 1);
    assert.equal(JSON.parse(received[0]!).taskId, "a");
    db.exec("INSERT INTO task_events VALUES('a',3,'finished')");
    await callbacks.tick();
    await callbacks.tick();
    assert.equal(received.length, 6);
    assert.equal(
      db.prepare("SELECT delivered FROM task_callbacks WHERE kind='finished'").get()?.delivered,
      1,
    );
  } finally {
    db.close();
    await fixture.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
