// Task sandboxes against real bubblewrap: what a sandboxed harness can and cannot reach, how the
// session ends, and that nothing starts without a sandbox. The harness and model helper are fakes.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { SessionBackend, SessionHandle } from "../src/backends/types.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-box-"));
process.env.SWITCHBOARD_DIR = path.join(root, "state");
process.env.XDG_RUNTIME_DIR = path.join(root, "run");
for (const d of ["state", "run", "work", "work/task", "outside", "bin", "vibe/checks"]) fs.mkdirSync(path.join(root, d), { recursive: true, mode: 0o700 });
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const { SessionManager } = await import("../src/sessions.ts");
const { BridgeAdapters } = await import("../src/bridge/adapters.ts");
const { openOwnSocket, parseSandboxes, sandboxCwd } = await import("../src/sandbox/profile.ts");
const { discoverAdapters } = await import("harness-bridge/host");

let usable = process.platform === "linux";
try { execFileSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--unshare-all", "/usr/bin/true"], { stdio: "ignore" }); } catch { usable = false; }
const live = { skip: usable ? false : "bubblewrap is not usable here", timeout: 30_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | null | false, what: string, ms = 12_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) { const v = fn(); if (v) return v; }
  throw new Error(`timed out waiting for ${what}`);
}

const caps = JSON.stringify(["launch", "deliver", "mcp"]);
fs.writeFileSync(path.join(root, "vibe", "manifest.json"), JSON.stringify({ id: "vibe", name: "Fake", revision: 1, entry: "./adapter", executables: ["vibe"], platforms: ["linux"],
  capabilities: JSON.parse(caps), checks: [{ id: "noop", entry: "./checks/noop", gates: ["deliver"] }] }));
fs.writeFileSync(path.join(root, "vibe", "checks", "noop"), "#!/bin/sh\necho '{\"ok\":true,\"result\":{\"result\":\"pass\"}}'\n", { mode: 0o755 });
fs.writeFileSync(path.join(root, "vibe", "adapter"), `#!${process.execPath}
let input = ""; process.stdin.on("data", (d) => (input += d)); process.stdin.on("end", () => {
  const op = process.argv[2], req = input ? JSON.parse(input) : {};
  const out = (result) => process.stdout.write(JSON.stringify({ ok: true, result }) + "\\n");
  if (op === "describe") return out({ id: "vibe", revision: 1, capabilities: ${caps} });
  if (op === "probe") return out({ installed: true, version: "1.0.0", capabilities: ${caps} });
  if (op === "cleanup") return out({});
  out({ argv: [req.executable, req.mcpServers[0].url, req.binding.socket], env: { FROM_PLAN: "yes" }, cleanup: {}, capabilities: ${caps} });
});
`, { mode: 0o755 });
const harness = path.join(root, "bin", "vibe");

/** The harness: runs `body`, an async function body with these helpers, and writes what it returns. */
function harnessRuns(body: string): void {
  fs.writeFileSync(harness, `#!${process.execPath}
const fs = require("fs"), net = require("net"), http = require("http"), os = require("os"), path = require("path");
const [mcp, binding] = process.argv.slice(2);
const attempt = (f) => { try { f(); return "ok"; } catch (e) { return e.code || e.message; } };
const connect = (o) => new Promise((r) => { const s = net.connect(o); s.on("connect", () => { s.destroy(); r("ok"); }); s.on("error", (e) => r(e.code)); });
const ask = (url, method = "POST", headers = {}) => new Promise((r) => { const q = http.request(url, { method, headers }, (a) => { let b = ""; a.on("data", (d) => (b += d)); a.on("end", () => r([a.statusCode, b])); }); q.on("error", (e) => r([e.code])); q.end(method === "POST" ? "{}" : undefined); });
(async () => { const value = await (async () => { ${body} })(); fs.writeFileSync("out.tmp", JSON.stringify(value ?? null)); fs.renameSync("out.tmp", "out.json"); })();
`, { mode: 0o755 });
}
const helper = path.join(root, "helper.cjs");
fs.writeFileSync(helper, `const [priv, shared, mode] = process.argv.slice(2);
if (mode === "refuse") { console.log("No model: sign in first"); process.exit(1); }
require("fs").writeFileSync(priv + "/key", "secret");
require("net").createServer((s) => s.end("HELPER")).listen(shared + "/proxy.sock", () => console.log("ready"));
if (mode === "die") setTimeout(() => process.exit(3), 700);
process.on("SIGTERM", () => { require("fs").writeFileSync(${JSON.stringify(path.join(root, "outside", "helper-stopped"))}, "1"); process.exit(0); });
`);

/** Added to the environment of the daemon, so also of the supervisor. */
let hostEnv: Record<string, string> = {};
function manager(mode = "serve", over: Record<string, unknown> = {}) {
  const starts: { args: string[]; limits?: unknown }[] = [];
  const backend: SessionBackend = {
    name: "tmux", persistent: true,
    create(r) {
      starts.push({ args: [r.executable, ...r.args], limits: r.limits });
      const child = spawn(r.executable, r.args, { cwd: r.session.cwd, stdio: ["pipe", "pipe", "inherit"], env: { ...r.env, SWITCHBOARD_MCP_TOKEN: r.mcpToken!, SWITCHBOARD_MCP_AUTHORIZATION: "Bearer " + r.mcpToken } });
      const handle: SessionHandle = { pid: child.pid!, onData: (cb) => child.stdout!.on("data", cb), onExit: (cb) => child.on("exit", (code) => cb(code)),
        write: () => undefined, resize: () => undefined, signal: (force) => child.kill(force ? "SIGKILL" : "SIGTERM"), disconnect: () => undefined };
      return handle;
    },
  };
  const sandboxes = parseSandboxes({ box: { sources: ["reviews"], cwdRoots: [path.join(root, "work")], read: [path.join(root, "bin")],
    files: { ".vibe/config.toml": path.join(root, "config.toml") }, env: { EXTRA: "{shared}/ca.pem", PATH: "/opt/tools:{path}" }, helper: [process.execPath, helper, "{private}", "{shared}", mode], ...over } });
  fs.writeFileSync(path.join(root, "config.toml"), "theme = 1\n");
  const env = { PATH: process.env.PATH!, HOME: os.homedir(), OPENROUTER_API_KEY: "host-secret", SSH_AUTH_SOCK: "/x", XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR!, ...hostEnv };
  const registry = { resolved: () => ({ args: [] }), executablePath: () => harness, env, config: { agents: {} } };
  const sessions = new SessionManager({ port: 1, token: "t", hostLabel: "test", scrollbackBytes: 4096, workspaceRoots: [], sandboxes, bridge: { enabled: true, tasks: true } } as never,
    registry as never, { add: () => undefined, remove: () => undefined } as never, backend);
  const adapters = new BridgeAdapters(() => env as NodeJS.ProcessEnv, [root]);
  Object.defineProperty(adapters, "discovery", { value: discoverAdapters([root]) });
  sessions.useBridge(adapters);
  const launch = (origin = "http://127.0.0.1:9", o: Record<string, unknown> = {}) => sessions.createSession({ agent: "vibe", cwd: path.join(root, "work", "task"), sandbox: "box",
    managed: { source: "reviews", taskId: "t1", kind: "temporary" },
    taskMcp: { delivery: "bridge-v1", token: "k".repeat(43), servers: [{ name: "switchboard", url: origin + "/task-mcp/switchboard" }] }, ...o } as never);
  return { sessions, launch, starts };
}
const out = path.join(root, "work", "task", "out.json");
const result = () => until(() => fs.existsSync(out) && JSON.parse(fs.readFileSync(out, "utf8")) as Record<string, unknown>, "the harness's report");
test.beforeEach(() => { fs.rmSync(out, { force: true }); fs.rmSync(path.join(root, "outside", "helper-stopped"), { force: true }); });

test("a sandboxed harness reaches its folder, its MCP endpoint and the model helper, and nothing else", live, async () => {
  const seen: { url?: string; auth?: string }[] = [];
  const api = http.createServer((req, res) => { seen.push({ url: req.url, auth: req.headers.authorization }); req.resume().on("end", () => res.end("{\"api\":1}")); });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", () => r()));
  const port = (api.address() as net.AddressInfo).port;
  const outside = path.join(root, "outside");
  fs.writeFileSync(path.join(outside, "secret"), "s");
  harnessRuns(`
    const base = new URL(mcp).origin, run = path.dirname(path.dirname(binding));
    return {
      path: process.env.PATH, env: Object.keys(process.env), extra: process.env.EXTRA === run + "/model/ca.pem", home: fs.readdirSync(os.homedir()), config: fs.readFileSync(os.homedir() + "/.vibe/config.toml", "utf8"),
      configWrite: attempt(() => fs.writeFileSync(os.homedir() + "/.vibe/config.toml", "mine")),
      outside: attempt(() => fs.readdirSync(${JSON.stringify(outside)})), state: attempt(() => fs.readdirSync(${JSON.stringify(process.env.SWITCHBOARD_DIR)})),
      usr: attempt(() => fs.writeFileSync("/usr/x", "")), bin: attempt(() => fs.writeFileSync(process.argv[1], "")), shared: attempt(() => fs.writeFileSync(run + "/model/x", "")),
      priv: attempt(() => fs.readdirSync(run + "/private")), runtime: attempt(() => fs.readdirSync("/run/user")),
      pids: fs.readdirSync("/proc").filter((p) => /^[0-9]+$/.test(p)).length,
      host: await connect({ port: ${port}, host: "127.0.0.1" }), net: await connect({ port: 443, host: "1.1.1.1" }),
      model: await new Promise((r) => { let b = ""; net.connect(3128, "127.0.0.1").on("data", (d) => (b += d)).on("close", () => r(b)).on("error", (e) => r(e.code)); }),
      mcp: await ask(mcp), forged: await ask(mcp, "POST", { authorization: "Bearer other" }), get: await ask(mcp, "GET"),
      sessions: await ask(base + "/sessions"), other: await ask(base + "/task-mcp/other"), dots: await ask(base + "/task-mcp/switchboard/../../sessions"), query: await ask(base + "/task-mcp/switchboard?x=1"),
      sudo: (() => { try { require("child_process").execFileSync("sudo", ["-n", "true"], { stdio: "pipe" }); return "ok"; } catch { return "no"; } })(),
      userns: (() => { try { require("child_process").execFileSync("unshare", ["-U", "true"], { stdio: "pipe" }); return "ok"; } catch { return "no"; } })(),
    };`);
  const { sessions, launch, starts } = manager();
  const s = await launch(`http://127.0.0.1:${port}`);
  try {
    const r = await result();
    const env = r.env as string[];
    for (const name of ["OPENROUTER_API_KEY", "SSH_AUTH_SOCK", "DBUS_SESSION_BUS_ADDRESS"]) assert.ok(!env.includes(name), name);
    for (const name of ["FROM_PLAN", "EXTRA", "HTTPS_PROXY", "SWITCHBOARD_MCP_AUTHORIZATION"]) assert.ok(env.includes(name), name);
    assert.ok(!(r.home as string[]).includes(".ssh"));
    assert.equal(r.extra, true);
    assert.equal(r.path, `/opt/tools:${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin`);
    assert.equal(r.config, "theme = 1\n");
    assert.equal(r.configWrite, "ok");
    assert.equal(fs.readFileSync(path.join(root, "config.toml"), "utf8"), "theme = 1\n", "the harness changed only its copy");
    for (const k of ["outside", "state", "usr", "bin", "shared", "priv", "runtime", "host", "net"]) assert.notEqual(r[k], "ok", k);
    assert.ok((r.pids as number) < 10, "only the sandbox's own processes");
    assert.equal(r.model, "HELPER");
    assert.deepEqual(r.mcp, [200, "{\"api\":1}"]);
    assert.deepEqual(r.forged, [200, "{\"api\":1}"]);
    assert.equal((r.get as number[])[0], 405);
    for (const k of ["sessions", "other", "dots", "query"]) assert.equal((r[k] as number[])[0], 403, k);
    assert.deepEqual(seen, Array(2).fill({ url: "/task-mcp/switchboard", auth: "Bearer " + "k".repeat(43) }), "the task's own token, whatever the harness sends");
    assert.deepEqual(starts[0]!.limits, { memoryGB: 8, tasks: 4096 });
    assert.equal(r.sudo, "no");
    assert.equal(r.userns, "no");
    assert.ok(!starts[0]!.args.join(" ").includes("k".repeat(43)));
  } finally { api.close(); await sessions.kill(s.id); }
});

test("the MCP endpoint is reached over TLS when the intake's address is https, and only with a valid certificate", live, async () => {
  const key = path.join(root, "key.pem"), cert = path.join(root, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const seen: unknown[] = [];
  const api = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => { seen.push(req.headers.authorization); req.resume().on("end", () => res.end("tls")); });
  await new Promise<void>((r) => api.listen(0, "localhost", () => r()));
  const origin = `https://localhost:${(api.address() as net.AddressInfo).port}`;
  harnessRuns("return { mcp: await ask(mcp) };");
  try {
    for (const trusted of [true, false]) {
      hostEnv = trusted ? { NODE_EXTRA_CA_CERTS: cert } : {};
      fs.rmSync(out, { force: true });
      const { sessions, launch } = manager();
      const s = await launch(origin);
      try { assert.deepEqual((await result()).mcp, trusted ? [200, "tls"] : [502, ""]); } finally { await sessions.kill(s.id); }
    }
    assert.deepEqual(seen, ["Bearer " + "k".repeat(43)], "the token goes only to the server whose certificate is valid");
  } finally { hostEnv = {}; api.close(); }
});

test("a requested close lets the harness clean up, then stops the helper and removes the run folder", live, async () => {
  harnessRuns(`process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync("cleaned", "1"); process.exit(0); }, 300)); setInterval(() => {}, 1000); return {};`);
  const { sessions, launch } = manager();
  const s = await launch();
  await result();
  const inside = Number(execFileSync("pgrep", ["-f", `^${process.execPath} ${harness}`], { encoding: "utf8" }).trim().split("\n")[0]);
  process.kill(inside, "SIGTERM"); // the session's scope signals every process; this backend only the first
  await sessions.kill(s.id);
  assert.ok(fs.existsSync(path.join(root, "work", "task", "cleaned")));
  await until(() => fs.existsSync(path.join(root, "outside", "helper-stopped")), "the helper to stop");
  await until(() => !fs.existsSync(s.sandbox!.runDir), "the run folder to go");
  assert.throws(() => process.kill(inside, 0));
  assert.equal(s.failure, undefined);
});

test("the harness's exit code is the session's, and the helper does not outlive it", live, async () => {
  harnessRuns(`setTimeout(() => process.exit(7), 200); return {};`);
  const { launch } = manager();
  const s = await launch();
  await until(() => s.status === "exited", "the exit");
  assert.equal(s.exitCode, 7);
  assert.equal(s.failure, undefined);
  await until(() => fs.existsSync(path.join(root, "outside", "helper-stopped")), "the helper to stop");
});

test("without a model helper the harness never starts, and the session says why", live, async () => {
  harnessRuns("return {};");
  const { launch } = manager("refuse");
  const s = await launch();
  await until(() => s.status === "exited", "the exit");
  assert.equal(s.failure, "No model: sign in first");
  assert.ok(!fs.existsSync(out));
});

test("a helper that dies takes the whole sandbox with it", live, async () => {
  harnessRuns(`process.on("SIGTERM", () => {}); setInterval(() => fs.writeFileSync("beat", String(Date.now())), 50); return {};`);
  const { launch } = manager("die");
  const s = await launch();
  await until(() => s.status === "exited", "the exit");
  assert.match(s.failure!, /model helper stopped \(exit code 3\)/);
  const beat = path.join(root, "work", "task", "beat");
  await sleep(150);
  const last = fs.readFileSync(beat, "utf8");
  await sleep(300);
  assert.equal(fs.readFileSync(beat, "utf8"), last, "nothing in the sandbox still runs");
});

test("a launch is refused, not opened up, when the sandbox does not fit", live, async () => {
  harnessRuns("return {};");
  const { launch, starts } = manager();
  const refused = (o: Record<string, unknown>, why: RegExp) => assert.rejects(launch(undefined, o), (e: { status?: number; message: string }) => e.status === 400 && why.test(e.message));
  await refused({ sandbox: "nope" }, /no profile nope/);
  await refused({ managed: { source: "other", taskId: "t", kind: "temporary" } }, /other may not use/);
  await refused({ cwd: path.join(root, "outside") }, /cwdRoots/);
  await refused({ cwd: path.join(root, "work") }, /cwdRoots/);
  const link = path.join(root, "work", "link");
  fs.symlinkSync(path.join(root, "outside"), link);
  await refused({ cwd: link }, /cwdRoots/);
  await assert.rejects(manager("serve", { read: [path.join(root, "missing")] }).launch(), /No sandbox: .*missing does not exist/);
  assert.equal(starts.length, 0);
  assert.throws(() => sandboxCwd({ cwdRoots: [path.join(root, "gone")] } as never, path.join(root, "work", "task")));
});

test("the daemon never follows a link a task put where its socket should be", { skip: process.platform !== "linux" }, async () => {
  const real = path.join(root, "run", "real.sock"), link = path.join(root, "run", "link.sock");
  const server = net.createServer((c) => c.end("hi")).listen(real);
  await new Promise((r) => server.once("listening", r));
  fs.symlinkSync(real, link);
  try {
    assert.throws(() => openOwnSocket(link), /not a socket/);
    const own = openOwnSocket(real);
    const text = await new Promise((r) => { let b = ""; net.connect(own.path).on("data", (d) => (b += String(d))).on("close", () => r(b)); });
    own.close();
    assert.equal(text, "hi");
  } finally { server.close(); }
});

test("sandbox profiles are checked when host.json is read", () => {
  const ok = { sources: ["a"], cwdRoots: ["/srv/work"], helper: ["/bin/h", "{private}", "{shared}"] };
  assert.deepEqual(Object.keys(parseSandboxes({ a: ok })), ["a"]);
  assert.deepEqual(Object.keys(parseSandboxes(undefined)), []);
  for (const bad of [{ ...ok, sources: [] }, { ...ok, cwdRoots: ["rel"] }, { ...ok, cwdRoots: [os.homedir()] }, { ...ok, read: ["/"] }, { ...ok, read: [path.dirname(os.homedir())] }, { ...ok, read: ["/run/user/1000"] },
    { ...ok, files: { "../x": "/a" } }, { ...ok, helper: ["h", "{private}", "{shared}"] }, { ...ok, helper: ["/bin/h"] }, { ...ok, extra: 1 }, { ...ok, memoryGB: 0 }, { ...ok, memoryGB: "8G" }])
    assert.throws(() => parseSandboxes({ a: bad }), /sandboxes\.a/);
});
