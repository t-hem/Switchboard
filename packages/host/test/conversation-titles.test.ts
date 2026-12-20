import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { SessionBackend, SessionHandle, SpawnRequest } from "../src/backends/types.ts";
import { SessionManager } from "../src/sessions.ts";
import { configureMcp } from "../src/tasks/harness-mcp.ts";
import { adapterFile } from "../src/tasks/adapters.ts";
import { titleHarness } from "../src/titles.ts";

// A user title follows the harness conversation: /clear drops it, /resume (in this PTY
// or a new one) brings it back. The hook is simulated by writing its report file.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-titles-"));
process.env.SWITCHBOARD_DIR = dir;

function fakeHandle(pid: number): SessionHandle {
  return { pid, onData: () => undefined, onExit: () => undefined, write: () => undefined, resize: () => undefined, signal: () => undefined, disconnect: () => undefined };
}
function setup(executable = "/usr/local/bin/claude-2", name: SessionBackend["name"] = "direct") {
  const created: SpawnRequest[] = [];
  const backend: SessionBackend = { name, persistent: false, create(r) { created.push(r); return fakeHandle(10 + created.length); } };
  const hostConfig = { port: 1, token: "t", hostLabel: "test", scrollbackBytes: 4096, workspaceRoots: [] };
  const registry = { resolved: () => ({ args: [] as string[] }), executablePath: () => executable, env: {}, config: { agents: {} } };
  const sessions = new SessionManager(hostConfig as never, registry as never, { add: () => undefined, remove: () => undefined } as never, backend);
  return { sessions, created };
}
function report(file: string, id: string, source: string, profile = "/p/claude-2") {
  // Run the real hook script, as Claude would.
  execFileSync(process.execPath, [adapterFile("session-start-title.mjs"), "claude"], {
    input: JSON.stringify({ session_id: id, source, hook_event_name: "SessionStart" }),
    env: { SWITCHBOARD_TITLE_FILE: file, CLAUDE_CONFIG_DIR: profile },
  });
}

test("only supported launchers are given a title observer", () => {
  assert.equal(titleHarness("/x/claude"), "claude");
  assert.equal(titleHarness("/x/claude-2"), "claude");
  assert.equal(titleHarness("C:\\x\\claude.cmd"), "claude");
  assert.equal(titleHarness("/x/claudette"), undefined);
  const { sessions, created } = setup("/usr/bin/vibe");
  sessions.create({ agent: "vibe", cwd: process.cwd() });
  assert.deepEqual(created[0]!.args, []);
  assert.equal(created[0]!.env.SWITCHBOARD_TITLE_FILE, undefined);
});

test("a named conversation loses its title on /clear and regains it on /resume", () => {
  const { sessions, created } = setup();
  const s = sessions.create({ agent: "claude 2", cwd: process.cwd() });
  const req = created[0]!;
  const file = req.env.SWITCHBOARD_TITLE_FILE!;
  const settings = JSON.parse(fs.readFileSync(req.args[req.args.indexOf("--settings") + 1]!, "utf8"));
  assert.deepEqual(settings.hooks.SessionStart[0].hooks[0].args, [adapterFile("session-start-title.mjs"), "claude"]);

  report(file, "conv-A", "startup");
  assert.deepEqual(sessions.get(s.id)!.conversation, { harness: "claude", profile: "/p/claude-2", id: "conv-A" });
  sessions.setCustomTitle(s.id, "Named A");
  assert.equal(sessions.get(s.id)!.titles!.user, "Named A");

  report(file, "conv-B", "clear");
  assert.equal(sessions.get(s.id)!.titles!.user, null);
  report(file, "conv-B", "compact");
  assert.equal(sessions.get(s.id)!.titles!.user, null);

  report(file, "conv-A", "resume");
  assert.equal(sessions.get(s.id)!.titles!.user, "Named A");

  // A different PTY (a later terminal) resuming the same conversation gets the title too.
  const other = sessions.create({ agent: "claude 2", cwd: process.cwd() });
  report(created[1]!.env.SWITCHBOARD_TITLE_FILE!, "conv-A", "resume");
  assert.equal(sessions.list().find((x) => x.id === other.id)!.titles!.user, "Named A");
  // ...but not one on another account with the same ID.
  const third = sessions.create({ agent: "claude", cwd: process.cwd() });
  report(created[2]!.env.SWITCHBOARD_TITLE_FILE!, "conv-A", "resume", "");
  assert.equal(sessions.get(third.id)!.titles!.user, null);
});

test("a title given before the hook reports is adopted by the first conversation", () => {
  const { sessions, created } = setup();
  const s = sessions.create({ agent: "claude", cwd: process.cwd() });
  sessions.setCustomTitle(s.id, "Early");
  const file = created[0]!.env.SWITCHBOARD_TITLE_FILE!;
  report(file, "conv-E", "startup");
  assert.equal(sessions.get(s.id)!.titles!.user, "Early");
  report(file, "conv-F", "clear");
  assert.equal(sessions.get(s.id)!.titles!.user, null);
  report(file, "conv-E", "resume");
  assert.equal(sessions.get(s.id)!.titles!.user, "Early");
});

test("task launches put the title hook in their own settings", () => {
  const env = { SWITCHBOARD_TITLE_FILE: path.join(dir, "x.json") };
  const binding = { token: "t", servers: [{ name: "switchboard", url: "http://127.0.0.1:1/mcp" }] };
  const plain = configureMcp(path.join(dir, "m1"), "claude", binding as never, [], env);
  const file = plain.args[plain.args.indexOf("--settings") + 1]!;
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).hooks.SessionStart.length, 1);
  const delivery = configureMcp(path.join(dir, "m2"), "claude", { ...binding, delivery: "claude-v1" } as never, [], env);
  assert.equal(delivery.args.filter((a) => a === "--settings").length, 1);
  const hooks = JSON.parse(fs.readFileSync(delivery.args[delivery.args.indexOf("--settings") + 1]!, "utf8")).hooks;
  assert.equal(hooks.SessionStart.length, 2);
});

async function reportPi(file: string, id: string, reason: string, profile?: string) {
  // Load the real extension with a stand-in for Pi's API and fire session_start.
  const prev = { file: process.env.SWITCHBOARD_TITLE_FILE, dir: process.env.PI_CODING_AGENT_DIR };
  process.env.SWITCHBOARD_TITLE_FILE = file;
  if (profile === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = profile;
  try {
    const { default: extension } = await import(adapterFile("pi-title.mjs") + "?t=" + Math.random());
    let handler: ((e: unknown, ctx: unknown) => void) | undefined;
    extension({ on: (name: string, fn: typeof handler) => { if (name === "session_start") handler = fn; } });
    handler!({ reason }, { sessionManager: { getSessionId: () => id } });
  } finally {
    if (prev.file === undefined) delete process.env.SWITCHBOARD_TITLE_FILE; else process.env.SWITCHBOARD_TITLE_FILE = prev.file;
    if (prev.dir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev.dir;
  }
}

test("Pi sessions keep their title across /new and /resume", async () => {
  assert.equal(titleHarness("/x/pi"), "pi");
  assert.equal(titleHarness("C:\\x\\pi.cmd"), "pi");
  assert.equal(titleHarness("/x/pip"), undefined);
  const { sessions, created } = setup("/home/u/.local/bin/pi");
  const s = sessions.create({ agent: "pi", cwd: process.cwd() });
  const req = created[0]!;
  assert.equal(req.args[req.args.indexOf("--extension") + 1], adapterFile("pi-title.mjs"));
  assert.ok(!req.args.includes("--settings"));
  const file = req.env.SWITCHBOARD_TITLE_FILE!;

  await reportPi(file, "pi-1", "startup");
  assert.deepEqual(sessions.get(s.id)!.conversation, { harness: "pi", profile: "", id: "pi-1" });
  sessions.setCustomTitle(s.id, "Pi named");
  await reportPi(file, "pi-1", "reload");
  assert.equal(sessions.get(s.id)!.titles!.user, "Pi named");
  await reportPi(file, "pi-2", "new");
  assert.equal(sessions.get(s.id)!.titles!.user, null);
  await reportPi(file, "pi-1", "resume");
  assert.equal(sessions.get(s.id)!.titles!.user, "Pi named");
  // A Claude conversation with the same ID is a different conversation.
  const c = sessions.create({ agent: "claude", cwd: process.cwd() });
  report(created[1]!.env.SWITCHBOARD_TITLE_FILE!, "pi-1", "resume", "");
  assert.equal(sessions.get(c.id)!.titles!.user, null);
});

test("Pi task launches load the title extension after their own", () => {
  const env = { SWITCHBOARD_TITLE_FILE: path.join(dir, "y.json") };
  const binding = { token: "t", servers: [{ name: "switchboard", url: "http://127.0.0.1:1/mcp" }], tools: ["read"] };
  const { args } = configureMcp(path.join(dir, "m3"), "pi", binding as never, [], env);
  const extensions = args.flatMap((a, i) => (a === "--extension" ? [args[i + 1]] : []));
  assert.equal(extensions.length, 2);
  assert.equal(extensions[1], adapterFile("pi-title.mjs"));
});

test("observer files of sessions that are gone are swept only on request", () => {
  const stale = path.join(dir, "conversations", "goneSession.json");
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, "{}");
  fs.writeFileSync(stale.replace(/\.json$/, ".settings.json"), "{}");
  const { sessions } = setup();
  assert.ok(fs.existsSync(stale), "constructing a manager must not sweep");
  sessions.sweepTitleObservers();
  assert.ok(!fs.existsSync(stale));
  assert.ok(!fs.existsSync(stale.replace(/\.json$/, ".settings.json")));
});

test("direct Codex launches keep native arguments", () => {
  assert.equal(titleHarness("/x/codex"), "codex");
  const { sessions, created } = setup("/usr/bin/codex");
  sessions.create({ agent: "codex", cwd: process.cwd() });
  // Any -c override puts Codex in embedded mode, away from its shared background server.
  assert.deepEqual(created[0]!.args, []);
  assert.equal(created[0]!.env.SWITCHBOARD_TITLE_FILE, undefined);
});

test("verified tmux Codex launches bind names to the selected thread across PTYs", () => {
  const binary = path.join(dir, "codex");
  fs.writeFileSync(binary, "#!/bin/sh\necho codex-cli 0.177.4\n", { mode: 0o700 });
  const { sessions, created } = setup(binary, "tmux");
  const create = () => sessions.create({ agent: "codex", cwd: process.cwd() });
  const first = create();
  assert.deepEqual(created[0]!.args, [adapterFile("codex-delivery.mjs"), "--session", binary]);
  // An operator PTY accepts follow-up prompts with a token for itself alone.
  const env = created[0]!.env;
  assert.equal(first.delivery, "codex-v1");
  assert.equal(env.SWITCHBOARD_SESSION_ID, first.id);
  assert.equal(env.SWITCHBOARD_DELIVERY_PATH, `/sessions/${first.id}/delivery/`);
  assert.ok(sessions.deliveries.matches(first.id, env.SWITCHBOARD_DELIVERY_TOKEN));
  assert.ok(sessions.acceptsDelivery(first.id));
  function select(index: number, id: string, source: string) {
    const file = created[index]!.env.SWITCHBOARD_TITLE_FILE!;
    fs.writeFileSync(file + ".tmp", JSON.stringify({ harness: "codex", profile: "", id, source }));
    fs.renameSync(file + ".tmp", file);
  }
  select(0, "parent", "startup");
  sessions.setCustomTitle(first.id, "Switchboard Codex");
  select(0, "child", "fork");
  assert.equal(sessions.get(first.id)!.titles!.user, null);
  select(0, "parent", "resume");
  assert.equal(sessions.get(first.id)!.titles!.user, "Switchboard Codex");
  select(0, "empty", "new");
  assert.equal(sessions.get(first.id)!.titles!.user, null);
  const second = create();
  select(1, "parent", "resume");
  assert.equal(sessions.get(second.id)!.titles!.user, "Switchboard Codex");
});

test("Vibe selects titles from successful attached sessions and preserves its profile", { skip: process.platform !== "linux" }, () => {
  const bin = fs.mkdtempSync(path.join(dir, "vibe-bin-"));
  const binary = path.join(bin, "vibe");
  const python = path.join(bin, "python3");
  fs.symlinkSync("/usr/bin/python3", python);
  fs.writeFileSync(path.join(bin, "vibe-app-server"), "");
  fs.writeFileSync(binary, `#!${python}\nprint("vibe 3.2.3")\n`, { mode: 0o700 });
  const { sessions, created } = setup(binary, "tmux");
  const create = () => sessions.create({ agent: "vibe", cwd: dir });
  const first = create();
  assert.deepEqual(created[0]!.args, ["-I", adapterFile("vibe_delivery.py"), "--session"]);
  assert.equal(first.delivery, "vibe-v1");
  assert.equal(created[0]!.env.VIBE_HOME, undefined);
  function select(index: number, method: string, id: string, params = {}, fail = false) {
    const file = created[index]!.env.SWITCHBOARD_TITLE_FILE!;
    const response = fail ? { error: {} } : { result: { state: { session: { id } } } };
    const server = [
      "import json, os, sys",
      "for line in sys.stdin:",
      "    response = json.loads(os.environ['FIXTURE_RESPONSE'])",
      "    response['id'] = json.loads(line)['id']",
      "    print(json.dumps(response), flush=True)",
    ].join("\n");
    execFileSync(python, ["-I", adapterFile("vibe_delivery.py"), "--observe-only", "--relay", python, "-c", server], {
      env: { HOME: dir, SWITCHBOARD_TITLE_FILE: file, FIXTURE_RESPONSE: JSON.stringify(response) },
      input: JSON.stringify({ method, params, id: 1 }) + "\n",
    });
  }
  select(0, "session/start", "parent");
  sessions.setCustomTitle(first.id, "Named Vibe");
  select(0, "session/fork", "child", { attach: false });
  select(0, "session/start", "warmup", { kind: "ephemeral" });
  select(0, "session/resume", "missing", {}, true);
  assert.equal(sessions.get(first.id)!.conversation!.id, "parent");
  select(0, "session/history/clear", "fresh");
  assert.equal(sessions.get(first.id)!.titles!.user, null);
  const next = create();
  select(1, "session/resume", "parent");
  assert.equal(sessions.get(next.id)!.titles!.user, "Named Vibe");
});

test("a title is not adopted by a conversation that clear, new or fork began", async () => {
  const { sessions, created } = setup();
  const s = sessions.create({ agent: "claude", cwd: process.cwd() });
  // Resume an unnamed conversation, name it, then /clear before any hook report.
  sessions.setCustomTitle(s.id, "Named elsewhere");
  report(created[0]!.env.SWITCHBOARD_TITLE_FILE!, "conv-cleared", "clear");
  assert.equal(sessions.get(s.id)!.titles!.user, null);
  const p = sessions.create({ agent: "claude", cwd: process.cwd() });
  sessions.setCustomTitle(p.id, "Named before new");
  await reportPi(created[1]!.env.SWITCHBOARD_TITLE_FILE!, "pi-new", "new");
  assert.equal(sessions.get(p.id)!.titles!.user, null);
});

function hook(attention: string, event: Record<string, unknown>) {
  // Run the real attention hook, as Claude would.
  execFileSync(process.execPath, [adapterFile("claude-attention.mjs")], {
    input: JSON.stringify(event), env: { SWITCHBOARD_ATTENTION_FILE: attention },
  });
}

test("a Claude prompt shows as attention until it is answered", () => {
  const { sessions, created } = setup();
  const s = sessions.create({ agent: "claude", cwd: process.cwd() });
  const req = created[0]!;
  const attention = req.env.SWITCHBOARD_ATTENTION_FILE!;
  const settings = JSON.parse(fs.readFileSync(req.args[req.args.indexOf("--settings") + 1]!, "utf8"));
  assert.deepEqual(settings.hooks.PermissionRequest[0].hooks[0].args, [adapterFile("claude-attention.mjs")]);
  assert.deepEqual(settings.hooks.SessionStart[0].hooks[0].args, [adapterFile("session-start-title.mjs"), "claude"]);
  report(req.env.SWITCHBOARD_TITLE_FILE!, "conv-A", "startup");

  assert.equal(sessions.get(s.id)!.attention, undefined);
  hook(attention, { hook_event_name: "PermissionRequest", tool_name: "Bash" });
  assert.equal(sessions.get(s.id)!.attention!.kind, "approval");
  // Arrow keys move through the options; they answer nothing.
  sessions.write(s.id, "\x1b[B");
  assert.equal(sessions.get(s.id)!.attention!.kind, "approval");
  hook(attention, { hook_event_name: "PostToolUse", tool_name: "Bash" });
  assert.equal(sessions.get(s.id)!.attention, undefined);
  assert.equal(fs.existsSync(attention), false);

  // A subagent's prompt is not closed by the main agent's tools, only by its own.
  hook(attention, { hook_event_name: "PermissionRequest", tool_name: "Edit", agent_id: "sub1" });
  hook(attention, { hook_event_name: "PostToolUse", tool_name: "Read" });
  assert.equal(sessions.get(s.id)!.attention!.kind, "approval");
  hook(attention, { hook_event_name: "PostToolUse", tool_name: "Edit", agent_id: "sub1" });
  assert.equal(sessions.get(s.id)!.attention, undefined);

  // Refusing runs no hook: the keystroke that closes the dialog sets the report aside.
  hook(attention, { hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion" });
  assert.equal(sessions.get(s.id)!.attention!.kind, "question");
  sessions.write(s.id, "\x1b");
  assert.equal(sessions.get(s.id)!.attention, undefined);
  // ...but a prompt opened after that keystroke shows again.
  const later = Date.now() + 5;
  while (Date.now() < later) { /* the next report must carry a later timestamp */ }
  hook(attention, { hook_event_name: "PermissionRequest", tool_name: "Bash" });
  assert.equal(sessions.get(s.id)!.attention!.kind, "approval");
  hook(attention, { hook_event_name: "UserPromptSubmit" });
  assert.equal(sessions.get(s.id)!.attention, undefined);
});

test("task launches report Claude prompts alongside the delivery hooks", () => {
  const dirFor = fs.mkdtempSync(path.join(os.tmpdir(), "sb-attn-task-"));
  const binding = { token: "x", delivery: "claude-v1", servers: [{ name: "switchboard", url: "http://127.0.0.1:1/task-mcp/switchboard" }] };
  const { args } = configureMcp(path.join(dirFor, "b"), "claude", binding as never, [],
    { SWITCHBOARD_TITLE_FILE: path.join(dirFor, "t.json"), SWITCHBOARD_ATTENTION_FILE: path.join(dirFor, "a.json") });
  const hooks = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1]!, "utf8")).hooks;
  assert.equal(hooks.Stop.length, 2);
  assert.ok(hooks.PostToolUse.some((h: { matcher?: string }) => h.matcher === "mcp__switchboard__receive_followup"));
  assert.deepEqual(hooks.PermissionRequest[0].hooks[0].args, [adapterFile("claude-attention.mjs")]);
  fs.rmSync(dirFor, { recursive: true, force: true });
});
