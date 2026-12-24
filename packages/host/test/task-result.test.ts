import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { parseLaunchRequest } from "../src/tasks/launch-request.js";
import { defaultPolicy } from "../src/tasks/gate.js";
import { TaskStore } from "../src/tasks/store.js";
import { parseLaunch } from "../src/tasks/routing.js";
import type { Binding } from "../src/tasks/result-mcp.js";

test("external MCP tools and explicit results are scoped to one durable attempt", async () => {
  const upstream = Fastify(),
    temp = mkdtempSync(path.join(tmpdir(), "result-mcp-")),
    file = path.join(temp, "tasks.sqlite");
  const externalSecret = "fixture-only-upstream",
    calls: string[] = [];
  upstream.post("/mcp", async (req, reply) => {
    assert.equal(req.headers.authorization, "Bearer " + externalSecret);
    const { id, method, params } = req.body as { id: number; method: string; params: Record<string, string> };
    if (id === undefined) return reply.code(202).send();
    let result: unknown;
    if (method === "initialize")
      result = {
        protocolVersion: "2025-06-18",
        serverInfo: { name: "fixture", version: "1" },
        capabilities: { tools: {} },
      };
    if (method === "tools/list")
      result = {
        tools: ["get_task", "forbidden"].map((name) => ({ name, inputSchema: { type: "object" } })),
      };
    if (method === "tools/call") {
      calls.push(params.name!);
      result = { content: [{ type: "text", text: "fixture task" }] };
    }
    return { jsonrpc: "2.0", id, result };
  });
  let service = Fastify(),
    store = new TaskStore(file);
  try {
    const url = (await upstream.listen({ port: 0, host: "127.0.0.1" })) + "/mcp";
    const config = parseLaunch(
      {
        hosts: { local: { url: "http://localhost", token: "host" } },
        mcpBaseUrl: "http://localhost",
        applications: {
          app: {
            defaultProfile: "routine",
            mcpUrls: [url],
            resultTools: { jobs: ["finalize_resume"] },
            profiles: { routine: [{ host: "local", workspace: "fixture", cwd: temp, agent: "pi" }] },
          },
        },
      },
      { app: "secret" },
    )!;
    const body = {
      harness: "codex",
      prompt: "Use get_task",
      model: "fixture/cheap",
      label: "test",
      tools: ["get_task"],
      idempotencyKey: "retry",
      mcpServers: [
        { name: "jobs", transport: "http", url, headers: { Authorization: "Bearer " + externalSecret } },
      ],
    };
    const request = parseLaunchRequest(body)!;
    const { id } = store.accept("app", request);
    assert.equal(store.accept("app", request).id, id);
    let binding: Binding | undefined;
    let key = "";
    let status = "running";
    const worker = store.dispatcher(config, async (_target, route, data) => {
      if (route === "/health")
        return {
          taskMcpVersion:1, bridgeTasks:true,
          sessionBackend: "tmux",
          agents: [{ name: "pi", available: true, bridge:{adapter:"codex",installed:true,capabilities:["launch","deliver","mcp"]} }],
        };
      if (route.endsWith("/deliveries")) return { state: "delivered", reason: null };
      if (data) {
        const launch = data as {
          idempotencyKey: string;
          cwd: string;
          taskMcp: Binding;
          label: string;
        };
        assert.equal(launch.cwd, temp);
        assert.equal((launch as { initialPrompt?: string }).initialPrompt, undefined);
        assert.equal(launch.label, body.label);
        assert.ok(!JSON.stringify(data).includes(externalSecret));
        binding = launch.taskMcp;
        key = launch.idempotencyKey;
        return { id: "pty", idempotencyKey: key, status };
      }
      return [{ id: "pty", idempotencyKey: key, status }];
    });
    await worker.launch(id);
    assert.ok(binding);
    assert.equal(binding.model, body.model);
    assert.ok(!JSON.stringify(store.lookup("app", id)).includes(externalSecret));
    assert.ok(!JSON.stringify(store.gate.detail(1)).includes(externalSecret));
    store.mcp.register(service);
    const rpc = (name: string, method: string, params: unknown = {}, token = binding!.token) =>
      service.inject({
        method: "POST",
        url: "/task-mcp/" + name,
        headers: { authorization: "Bearer " + token },
        payload: { jsonrpc: "2.0", id: 1, method, params },
      });
    assert.equal((await rpc("jobs", "tools/list", {}, "app-key")).statusCode, 401);
    const list = (await rpc("jobs", "tools/list")).json();
    assert.deepEqual(
      list.result.tools.map((t: { name: string }) => t.name),
      ["get_task"],
    );
    assert.ok((await rpc("jobs", "tools/call", { name: "forbidden" })).json().error);
    assert.equal(
      (await rpc("jobs", "tools/call", { name: "get_task" })).json().result.content[0].text,
      "fixture task",
    );
    assert.deepEqual(calls, ["get_task"]);
    status = "exited";
    await worker.tick();
    assert.equal(store.lookup("app", id)?.status, "awaiting_result");
    const report = { name: "report_result", arguments: { findings: "Done", artifacts: ["fixture:receipt"] } };
    const first = (await rpc("switchboard", "tools/call", report)).json().result;
    assert.equal(first.structuredContent.taskId, id);
    await service.close();
    store.close();
    store = new TaskStore(file, undefined, { ...defaultPolicy, cooldownMs: 0 });
    service = Fastify();
    store.mcp.register(service, config);
    assert.deepEqual((await rpc("switchboard", "tools/call", report)).json().result, first);
    assert.ok(
      (await rpc("switchboard", "tools/call", { ...report, arguments: { findings: "Changed" } })).json()
        .error,
    );
    assert.deepEqual(store.lookup("app", id)?.result, report.arguments);
    assert.equal(store.lookup("another-app", id), null);
    const db = new DatabaseSync(file);
    db.prepare("INSERT INTO task_attempts(id,task_id,host,created_at) VALUES('new',?,'local',?)").run(
      id,
      Date.now(),
    );
    db.close();
    assert.equal((await rpc("switchboard", "tools/call", report)).statusCode, 401);
    const next = store.accept(
      "app",
      parseLaunchRequest({ ...body, idempotencyKey: "next", tools: ["finalize_resume"] })!,
    );
    await store
      .dispatcher(config, async (_target, route, data) => {
        if (route === "/health")
          return {
            taskMcpVersion:1, bridgeTasks:true,
            sessionBackend: "tmux",
            agents: [{ name: "pi", available: true, bridge:{adapter:"codex",installed:true,capabilities:["launch","deliver","mcp"]} }],
          };
        const created = data as { taskMcp: Binding; idempotencyKey: string };
        binding = created.taskMcp;
        return { id: "pty-two", idempotencyKey: created.idempotencyKey, status: "running" };
      })
      .launch(next.id);
    const finalized = await rpc("jobs", "tools/call", { name: "finalize_resume" });
    assert.equal(finalized.json().result.content[0].text, "fixture task");
    assert.equal(store.lookup("app", next.id)?.status, "completed");
    assert.deepEqual(store.lookup("app", next.id)?.result, {
      findings: [{ type: "text", text: "fixture task" }],
      server: "jobs",
      tool: "finalize_resume",
    });
  } finally {
    await service.close();
    store.close();
    await upstream.close();
    rmSync(temp, { recursive: true, force: true });
  }
});
