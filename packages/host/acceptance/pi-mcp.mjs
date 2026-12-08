// Installed Pi, generated session configuration, local streaming model and two
// disposable MCP endpoints. No provider credentials or application data needed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { configureMcp } from "../dist/tasks/harness-mcp.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sw-pi-mcp-")),
  app = Fastify();
const token = "fixture-only-attempt-token",
  called = [];
let turns = 0;
const deliveryText = "/quit\nSecond line 雪 $(literal)";
let testingDelivery = false,
  claims = 0,
  delivered = false,
  received = 0;
app.post("/task-delivery/claim", async (req, reply) => {
  assert.equal(req.headers.authorization, "Bearer " + token);
  if (!testingDelivery || claims || !req.body.idle) return reply.code(204).send();
  claims++;
  return { id: "fixture-delivery", receipt: "fixture-receipt", content: deliveryText, interrupt: false };
});
app.post("/task-delivery/ack", async (req, reply) => {
  assert.equal(req.headers.authorization, "Bearer " + token);
  assert.deepEqual(req.body, { id: "fixture-delivery", receipt: "fixture-receipt", outcome: "delivered" });
  delivered = true;
  return reply.code(204).send();
});
app.post("/task-mcp/:server", async (req, reply) => {
  assert.equal(req.headers.authorization, "Bearer " + token);
  const { id, method, params } = req.body;
  if (id === undefined) return reply.code(202).send();
  const name = req.params.server === "switchboard" ? "report_result" : "get_task";
  let result = {};
  if (method === "initialize")
    result = {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name, version: "1" },
    };
  if (method === "tools/list")
    result = {
      tools: [
        {
          name,
          description: "Fixture tool",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
    };
  if (method === "tools/call") {
    assert.equal(params.name, name);
    called.push(name);
    result = { content: [{ type: "text", text: "recorded" }] };
  }
  return { jsonrpc: "2.0", id, result };
});
app.post("/v1/chat/completions", async (req, reply) => {
  assert.equal(req.body.model, "cheap");
  assert.deepEqual(req.body.tools.map((t) => t.function.name).sort(), ["get_task", "report_result"]);
  if (testingDelivery) {
    assert.ok(
      req.body.messages.some(
        (m) =>
          m.content === deliveryText ||
          (Array.isArray(m.content) && m.content.some((c) => c.text === deliveryText)),
      ),
    );
    received++;
  }
  const name = testingDelivery ? undefined : ["get_task", "report_result"][turns++];
  const delta = name
    ? {
        role: "assistant",
        tool_calls: [
          { index: 0, id: "call_" + turns, type: "function", function: { name, arguments: "{}" } },
        ],
      }
    : { role: "assistant", content: "Done" };
  const chunks = [
    { delta, finish_reason: null },
    { delta: {}, finish_reason: name ? "tool_calls" : "stop" },
  ].map(
    (choice) =>
      "data: " +
      JSON.stringify({
        id: "fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: "cheap",
        choices: [{ index: 0, ...choice }],
      }) +
      "\n\n",
  );
  return reply.type("text/event-stream").send(chunks.join("") + "data: [DONE]\n\n");
});
try {
  const origin = await app.listen({ port: 0, host: "127.0.0.1" });
  fs.writeFileSync(
    path.join(dir, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: origin + "/v1",
          api: "openai-completions",
          apiKey: "fixture",
          models: [{ id: "cheap" }],
        },
      },
    }),
  );
  const binding = {
    token,
    model: "fixture/cheap",
    tools: ["get_task"],
    servers: ["switchboard", "job-finder"].map((name) => ({ name, url: origin + "/task-mcp/" + name })),
  };
  const config = configureMcp(path.join(dir, "binding"), "pi", binding, [], {
    PATH: process.env.PATH,
    HOME: dir,
    PI_CODING_AGENT_DIR: dir,
    PI_OFFLINE: "1",
    SWITCHBOARD_MCP_TOKEN: token,
  });
  const child = spawn(
    process.env.PI_BIN ?? "pi",
    [
      ...config.args,
      "--print",
      "--offline",
      "--no-approve",
      "--no-session",
      "--",
      "Call get_task and report_result.",
    ],
    { cwd: dir, env: config.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let logs = "";
  child.stdout.on("data", (b) => (logs += b));
  child.stderr.on("data", (b) => (logs += b));
  const timeout = setTimeout(() => child.kill("SIGKILL"), 45000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(code, 0, logs);
    assert.deepEqual(called, ["get_task", "report_result"], logs);
  } finally {
    clearTimeout(timeout);
  }
  testingDelivery = true;
  const interactive = configureMcp(
    path.join(dir, "chat-binding"),
    "pi",
    { ...binding, delivery: "pi-v1" },
    [],
    config.env,
  );
  const chat = spawn(
    process.env.PI_BIN ?? "pi",
    [...interactive.args, "--mode", "rpc", "--offline", "--no-approve", "--no-session"],
    { cwd: dir, env: interactive.env, stdio: ["pipe", "pipe", "pipe"] },
  );
  let diagnostic = "";
  chat.stdout.on("data", (chunk) => {
    diagnostic += chunk;
  });
  chat.stderr.on("data", (chunk) => {
    diagnostic += chunk;
  });
  const closed = new Promise((resolve, reject) => {
    chat.once("error", reject);
    chat.once("close", resolve);
  });
  try {
    const until = Date.now() + 18000;
    while (Date.now() < until && chat.exitCode === null && !(received && delivered))
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(
      received === 1 && delivered,
      "Pi delivery claims=" +
        claims +
        " model turns=" +
        received +
        " ack=" +
        delivered +
        " " +
        diagnostic.slice(-1500),
    );
  } finally {
    chat.kill("SIGTERM");
    await closed;
  }
  console.log(
    "PASS real Pi received literal chat content, started one inference turn and acknowledged the matching message event",
  );
  console.log(
    "PASS real Pi selected model, exact tool list, external tool and explicit report using a local model fixture",
  );
} finally {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
