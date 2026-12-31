// Operator sessions launched through a Harness Bridge adapter: the real sample adapter and its
// synthetic harness, spawned by a pipe backend. The daemon side connects as owner and applies
// the binding's conversation and attention to the session.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-bridge-s-"));
process.env.SWITCHBOARD_DIR = dir;
process.env.XDG_RUNTIME_DIR = path.join(dir, "run");
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { mode: 0o700 });

const { SessionManager } = await import("../src/sessions.ts");
const { BridgeAdapters, bundledAdapterRoot } = await import("../src/bridge/adapters.ts");
const { discoverAdapters } = await import("harness-bridge/host");
import type { SessionBackend, SessionHandle, SpawnRequest } from "../src/backends/types.ts";

const harness = path.join(bundledAdapterRoot(), "sample", "fake-harness", "sample-harness");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | null | false, ms = 5000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) { const v = fn(); if (v) return v; }
  throw new Error("timed out");
}

function pipeBackend() {
  const created: SpawnRequest[] = [];
  const backend: SessionBackend = {
    name: "direct", persistent: false,
    create(r) {
      created.push(r);
      const child = spawn(r.executable, r.args, { env: r.env, stdio: ["pipe", "pipe", "inherit"] });
      const handle: SessionHandle = {
        pid: child.pid!,
        onData: (cb) => child.stdout!.on("data", cb),
        onExit: (cb) => child.on("exit", (code) => cb(code)),
        write: (d) => child.stdin!.write(d),
        resize: () => undefined,
        signal: (force) => child.kill(force ? "SIGKILL" : "SIGTERM"),
        disconnect: () => undefined,
      };
      return handle;
    },
  };
  return { backend, created };
}

function setup(args: string[] = []) {
  const { backend, created } = pipeBackend();
  const hostConfig = { port: 1, token: "t", hostLabel: "test", scrollbackBytes: 4096, workspaceRoots: [], bridge: { enabled: true, tasks: true } };
  const registry = { resolved: () => ({ args }), executablePath: () => harness, env: { PATH: process.env.PATH!, HOME: os.homedir(), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR! }, config: { agents: {} } };
  const sessions = new SessionManager(hostConfig as never, registry as never, { add: () => undefined, remove: () => undefined } as never, backend);
  sessions.useBridge(new BridgeAdapters(() => registry.env as NodeJS.ProcessEnv));
  return { sessions, created };
}

test("a Bridge launch spawns the adapter's plan and tracks the binding's conversation and attention", async () => {
  const { sessions, created } = setup();
  const s = await sessions.createSession({ agent: "sample", cwd: dir, idempotencyKey: "k1" });
  try {
    assert.equal(s.bridge?.adapter, "sample");
    assert.ok(Buffer.byteLength(s.bridge!.socket) <= 107);
    assert.equal(path.basename(created[0]!.executable), "bind", "the adapter's wrapper is spawned, not the harness");
    assert.ok(fs.existsSync(s.bridge!.stateDir));
    // The same key while running returns the same session.
    assert.equal((await sessions.createSession({ agent: "sample", cwd: dir, idempotencyKey: "k1" })).id, s.id);
    sessions.write(s.id, "hello\n");
    const conv = await until(() => sessions.get(s.id)?.conversation);
    assert.equal(conv.harness, "sample");
    assert.match(conv.id, /^conv-/);
    sessions.write(s.id, "/ask\n");
    const attention = await until(() => sessions.get(s.id)?.attention);
    assert.equal(attention.kind, "question");
    sessions.write(s.id, "yes\n");
    await until(() => !sessions.get(s.id)?.attention);
    // Resuming a running conversation returns the PTY already showing it.
    assert.equal((await sessions.createSession({ agent: "sample", cwd: dir, resume: { conversationId: conv.id } })).id, s.id);
  } finally {
    await sessions.kill(s.id);
  }
  await until(() => !fs.existsSync(s.bridge!.stateDir), 5000);
});

test("a conversation is saved once a turn runs in it, and can be reopened after it closes", async () => {
  const { sessions } = setup();
  const saved = (id: string) => sessions.savedSessions().find((s) => s.conversationId === id);
  const s = await sessions.createSession({ agent: "sample", cwd: dir });
  await until(() => sessions.get(s.id)?.delivery);
  sessions.write(s.id, "hello\n");
  const conv = await until(() => sessions.get(s.id)?.conversation);
  sessions.setCustomTitle(s.id, "Build review");
  await sleep(200);
  assert.equal(saved(conv.id), undefined, "a running session is not offered");
  await sessions.kill(s.id);
  const entry = await until(() => saved(conv.id));
  assert.deepEqual([entry.agent, entry.cwd, entry.name], ["sample", dir, "Build review"]);

  const again = await sessions.createSession({ agent: entry.agent, cwd: entry.cwd, resume: { conversationId: entry.conversationId } });
  await until(() => sessions.get(again.id)?.customTitle === "Build review");
  assert.equal(saved(conv.id), undefined);
  await sessions.kill(again.id);

  const before = sessions.savedSessions().length;
  const unused = await sessions.createSession({ agent: "sample", cwd: dir });
  await until(() => sessions.get(unused.id)?.delivery);
  await sessions.kill(unused.id);
  await sleep(100);
  assert.equal(sessions.savedSessions().length, before, "opened and closed: nothing to save");
});

test("follow-up delivery to a Bridge session goes through its binding", async () => {
  const { sessions } = setup();
  const s = await sessions.createSession({ agent: "sample", cwd: dir });
  try {
    await until(() => sessions.get(s.id)?.delivery === "bridge-v1");
    const r = await sessions.bridgeDeliver(s.id, { content: "from relay", idempotencyKey: "d1", mode: "active" })!;
    assert.equal(r.session, s.id);
    const again = await sessions.bridgeDeliver(s.id, { content: "from relay", idempotencyKey: "d1", mode: "active" })!;
    assert.equal(again.id, r.id, "idempotent by key");
    await assert.rejects(sessions.bridgeDeliver(s.id, { content: "other", idempotencyKey: "d1", mode: "active" })!, (e: { statusCode?: number }) => e.statusCode === 409);
    let state = "";
    for (const end = Date.now() + 5000; Date.now() < end && state !== "delivered"; await sleep(50)) state = (await sessions.bridgeReceipt(s.id, r.id))!.state;
    assert.equal(state, "delivered");
    assert.equal(await sessions.bridgeReceipt(s.id, "d-unknown"), undefined);
    assert.equal(sessions.bridgeDeliver("not-a-session", { content: "x", idempotencyKey: "k", mode: "active" }), null);
  } finally { await sessions.kill(s.id); }
});

test("a resume goes through prepareResume and opens that conversation", async () => {
  const { sessions } = setup();
  const s = await sessions.createSession({ agent: "sample", cwd: dir, resume: { conversationId: "conv-00000000-aaaa" } });
  try {
    const conv = await until(() => sessions.get(s.id)?.conversation);
    assert.equal(conv.id, "conv-00000000-aaaa");
  } finally { await sessions.kill(s.id); }
});

test("a malformed conversation id is a 400 and leaves nothing behind", async () => {
  const { sessions, created } = setup();
  await assert.rejects(sessions.createSession({ agent: "sample", cwd: dir, resume: { conversationId: "../x" } }), (e: { status?: number }) => e.status === 400);
  assert.equal(created.length, 0);
  assert.deepEqual(fs.existsSync(path.join(dir, "bridge")) ? fs.readdirSync(path.join(dir, "bridge")) : [], []);
});

test("an initial prompt is refused: the first prompt is a delivery", async () => {
  const { sessions, created } = setup();
  await assert.rejects(sessions.createSession({ agent: "sample", cwd: dir, initialPrompt: "hi" }), /as a delivery/);
  assert.equal(created.length, 0);
});

/** A minimal adapter that records its launch request and plans the harness itself (a sleep). */
function fakeMcpAdapter(root: string, id = "fakemcp", caps = ["launch", "deliver", "mcp"]) {
  const dir = path.join(root, id);
  const capsJson = JSON.stringify(caps);
  fs.mkdirSync(path.join(dir, "checks"), { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id, name: "Fake", revision: 1, entry: "./adapter",
    executables: [id + "-harness"], platforms: ["linux"], capabilities: caps,
    checks: [{ id: "noop", entry: "./checks/noop", gates: ["deliver"] }] }));
  fs.writeFileSync(path.join(dir, "checks", "noop"), "#!/bin/sh\necho '{\"ok\":true,\"result\":{\"result\":\"pass\"}}'\n", { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "adapter"), `#!${process.execPath}
let input = ""; process.stdin.on("data", (d) => (input += d)); process.stdin.on("end", () => {
  const op = process.argv[2], req = input ? JSON.parse(input) : {};
  const out = (result) => process.stdout.write(JSON.stringify({ ok: true, result }) + "\\n");
  if (op === "describe") return out({ id: "${id}", revision: 1, capabilities: ${capsJson} });
  if (op === "probe") return out({ installed: true, version: "1.0.0", capabilities: ${capsJson} });
  if (op === "cleanup") return out({});
  require("fs").writeFileSync(req.stateDir + "/request.json", input);
  out({ argv: [req.executable, "30"], env: {}, cleanup: {}, capabilities: ${capsJson} });
});
`, { mode: 0o755 });
  const harness = path.join(root, "bin", id + "-harness");
  fs.mkdirSync(path.dirname(harness), { recursive: true });
  fs.writeFileSync(harness, "#!/bin/sh\nexec sleep \"$1\"\n", { mode: 0o755 });
  return harness;
}

test("a bridge-v1 task launch is managed, carries MCP servers by SecretRef and hands the token to the backend", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-fakemcp-"));
  const fake = fakeMcpAdapter(root);
  const { backend, created } = pipeBackend();
  const hostConfig = { port: 1, token: "t", hostLabel: "test", scrollbackBytes: 4096, workspaceRoots: [], bridge: { enabled: true, tasks: true } };
  const registry = { resolved: () => ({ args: [] }), executablePath: () => fake, env: { PATH: process.env.PATH!, HOME: os.homedir() }, config: { agents: {} } };
  const sessions = new SessionManager(hostConfig as never, registry as never, { add: () => undefined, remove: () => undefined } as never, backend);
  sessions.useBridge(new BridgeAdapters(() => registry.env as NodeJS.ProcessEnv, [root]));
  const token = "x".repeat(43);
  const s = await sessions.createSession({ agent: "fake", cwd: dir, idempotencyKey: "task-1",
    managed: { source: "app", taskId: "t1", kind: "temporary" },
    taskMcp: { delivery: "bridge-v1", token, model: "m1", servers: [{ name: "switchboard", url: "http://c/task-mcp/switchboard" }] } });
  try {
    assert.deepEqual(s.managed, { source: "app", taskId: "t1", kind: "temporary" });
    assert.equal(s.label, "app · t1");
    const req = JSON.parse(fs.readFileSync(path.join(s.bridge!.stateDir, "request.json"), "utf8"));
    assert.equal(req.mode, "managed");
    assert.equal(req.model, "m1");
    assert.deepEqual(req.mcpServers, [{ name: "switchboard", transport: "http", url: "http://c/task-mcp/switchboard", headers: { Authorization: { env: "SWITCHBOARD_MCP_AUTHORIZATION" } } }]);
    assert.ok(!JSON.stringify(req).includes(token), "the token never reaches the adapter");
    assert.equal(created[0]!.mcpToken, token);
    assert.ok(!created[0]!.args.join(" ").includes(token));
    // Legacy bindings are gone: a task launch is bridge-v1 or nothing.
    await assert.rejects(sessions.createSession({ agent: "fake", cwd: dir, managed: { source: "app", taskId: "t2", kind: "temporary" },
      taskMcp: { delivery: "pi-v1" as never, token, servers: [] } }), (e: { status?: number }) => e.status === 400);
  } finally { await sessions.kill(s.id); fs.rmSync(root, { recursive: true, force: true }); }
});

/** onlyRoot: discover only the fake adapters, so a fake "pi" is not shadowed by the bundled one. */
function taskManager(fake: string, root: string, tasks = true, onlyRoot = false) {
  const { backend } = pipeBackend();
  const hostConfig = { port: 1, token: "t", hostLabel: "test", scrollbackBytes: 4096, workspaceRoots: [], bridge: { enabled: true, tasks } };
  const registry = { resolved: () => ({ args: [] }), executablePath: () => fake, env: { PATH: process.env.PATH!, HOME: os.homedir() }, config: { agents: {} } };
  const sessions = new SessionManager(hostConfig as never, registry as never, { add: () => undefined, remove: () => undefined } as never, backend);
  const adapters = new BridgeAdapters(() => registry.env as NodeJS.ProcessEnv, [root]);
  if (onlyRoot) Object.defineProperty(adapters, "discovery", { value: discoverAdapters([root]) });
  sessions.useBridge(adapters);
  return sessions;
}

test("a Pi task with a tool list asks for toolPolicy with Bridge tool names", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-fakepi-"));
  const sessions = taskManager(fakeMcpAdapter(root, "pi", ["launch", "deliver", "mcp", "toolPolicy"]), root, true, true);
  const s = await sessions.createSession({ agent: "pi", cwd: dir, idempotencyKey: "task-pi",
    managed: { source: "app", taskId: "tp", kind: "temporary" },
    taskMcp: { delivery: "bridge-v1", token: "x".repeat(43), tools: ["report_result"], servers: [{ name: "inventory", url: "http://c/task-mcp/inv" }] } });
  try {
    const req = JSON.parse(fs.readFileSync(path.join(s.bridge!.stateDir, "request.json"), "utf8"));
    assert.deepEqual(req.toolPolicy, { allow: ["inventory.report_result"] });
    assert.ok(req.required.includes("toolPolicy"));
  } finally { await sessions.kill(s.id); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a Pi task with a tool list is refused when the adapter has no toolPolicy", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-fakepi-"));
  const sessions = taskManager(fakeMcpAdapter(root, "pi"), root, true, true);
  try {
    await assert.rejects(sessions.createSession({ agent: "pi", cwd: dir, managed: { source: "app", taskId: "tq", kind: "temporary" },
      taskMcp: { delivery: "bridge-v1", token: "x".repeat(43), tools: ["report_result"], servers: [{ name: "s", url: "http://c/s" }] } }),
      (e: { status?: number }) => e.status === 400);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a worker without host.json bridge.tasks refuses task launches", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-fakemcp-"));
  const sessions = taskManager(fakeMcpAdapter(root), root, false);
  try {
    await assert.rejects(sessions.createSession({ agent: "fake", cwd: dir, managed: { source: "app", taskId: "tn", kind: "temporary" },
      taskMcp: { delivery: "bridge-v1", token: "x".repeat(43), servers: [] } }), /bridge\.tasks/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("bridge-v1 is refused for an adapter without mcp (the sample)", async () => {
  const { sessions } = setup();
  await assert.rejects(sessions.createSession({ agent: "sample", cwd: dir, managed: { source: "app", taskId: "t3", kind: "temporary" },
    taskMcp: { delivery: "bridge-v1", token: "y".repeat(43), servers: [] } }), (e: { status?: number }) => e.status === 400);
});

test("the remote proxy lists Bridge sessions and grants only the subscriber role", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { default: websocket } = await import("@fastify/websocket");
  const { default: WebSocket } = await import("ws");
  const { registerBridgeProxy } = await import("../src/bridge/proxy.ts");
  const { sessions } = setup();
  const s = await sessions.createSession({ agent: "sample", cwd: dir, idempotencyKey: "proxy-1" });
  const app = Fastify();
  await app.register(websocket);
  const sub = "s".repeat(32);
  registerBridgeProxy(app, { tokens: () => ["admin-token", sub], sessions, env: () => process.env });
  await app.listen({ port: 0, host: "127.0.0.1" });
  t.after(async () => { await app.close(); await sessions.kill(s.id); });
  const base = `127.0.0.1:${(app.server.address() as { port: number }).port}`;
  await until(() => sessions.get(s.id)?.delivery === "bridge-v1");

  assert.equal((await fetch(`http://${base}/bridge/sessions`)).status, 401);
  const listed = await (await fetch(`http://${base}/bridge/sessions`, { headers: { Authorization: "Bearer " + sub } })).json() as { id: string; source: string; adapter: string; socket?: string }[];
  const mine = listed.find((x) => x.id === s.id);
  assert.equal(mine?.source, "switchboard");
  assert.equal(mine?.adapter, "sample");
  assert.equal(mine?.socket, undefined, "the socket path is not exposed");

  const open = (role: string) => new Promise<{ replies: unknown[]; closed: Promise<number>; ws: InstanceType<typeof WebSocket> }>((resolve, reject) => {
    const ws = new WebSocket(`ws://${base}/bridge/sessions/${s.id}`, { headers: { Authorization: "Bearer " + sub } });
    const replies: unknown[] = [];
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    ws.on("message", (d) => replies.push(JSON.parse(String(d))));
    ws.on("open", () => { ws.send(JSON.stringify({ requestId: "h", op: "hello", args: { client: "test", role, bridgeMajor: 1 } })); resolve({ replies, closed, ws }); });
    ws.on("error", reject);
  });
  const owner = await open("owner");
  assert.equal(await owner.closed, 4003);

  const subscriber = await open("subscriber");
  await until(() => subscriber.replies.some((r) => (r as { requestId?: string }).requestId === "h"));
  assert.equal((subscriber.replies.find((r) => (r as { requestId?: string }).requestId === "h") as { ok: boolean }).ok, true);
  subscriber.ws.send(JSON.stringify({ requestId: "w", op: "whoami", args: {} }));
  const who = await until(() => subscriber.replies.find((r) => (r as { requestId?: string }).requestId === "w")) as { ok: boolean; error?: { code: string } };
  assert.equal(who.ok, false, "whoami cannot pass through the proxy");
  subscriber.ws.close();

  const status = await new Promise<number>((r) => new WebSocket(`ws://${base}/bridge/sessions/nope`, { headers: { Authorization: "Bearer " + sub } })
    .on("unexpected-response", (_req, res) => r(res.statusCode ?? 0)).on("error", () => undefined));
  assert.equal(status, 404);
});
