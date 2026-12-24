import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { SessionBackend, SessionHandle, SpawnRequest } from "../src/backends/types.ts";
import { SessionManager, resumeArgs, toolPolicyFor } from "../src/sessions.ts";
import { titleHarness } from "../src/titles.ts";

// POST /sessions with resume: { conversationId } reopens a saved harness conversation in an
// operator PTY, using each harness's own interactive resume command.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-resume-"));
process.env.SWITCHBOARD_DIR = dir;
const ID = "723095bc-fda0-4092-b563-9aaf099ac014";

function fakeHandle(pid: number): SessionHandle {
  return { pid, onData: () => undefined, onExit: () => undefined, write: () => undefined, resize: () => undefined, signal: () => undefined, disconnect: () => undefined };
}
function setup(executable: string, name: SessionBackend["name"] = "direct") {
  const created: SpawnRequest[] = [];
  const backend: SessionBackend = { name, persistent: false, create(r) { created.push(r); return fakeHandle(10 + created.length); } };
  const hostConfig = { port: 1, token: "t", hostLabel: "test", scrollbackBytes: 4096, workspaceRoots: [] };
  const registry = { resolved: () => ({ args: [] as string[] }), executablePath: () => executable, env: {}, config: { agents: {} } };
  const sessions = new SessionManager(hostConfig as never, registry as never, { add: () => undefined, remove: () => undefined } as never, backend);
  return { sessions, created };
}

test("each harness resumes with its own interactive command", () => {
  assert.deepEqual(resumeArgs("claude", ID), ["--resume", ID]);
  assert.deepEqual(resumeArgs("codex", ID), ["resume", ID]);
  assert.deepEqual(resumeArgs("vibe", ID), ["--resume", ID]);
  assert.deepEqual(resumeArgs("pi", ID), ["--session", ID]);
  assert.throws(() => resumeArgs(undefined, ID), /cannot resume/);
  for (const bad of ["", "short", "--fork-session", "../../etc/passwd", "a b c d e f g h"])
    assert.throws(() => resumeArgs("claude", bad), /full conversation ID/);
});

test("a resume launches the harness's own command and nothing else when no adapter claims it", () => {
  for (const [bin, agent, args] of [
    ["/usr/local/bin/claude-2", "claude 2", ["--resume", ID]],
    ["/usr/local/bin/pi", "pi", ["--session", ID]],
    ["/usr/local/bin/codex", "codex", ["resume", ID]],
  ] as const) {
    const { sessions, created } = setup(bin, "tmux");
    const session = sessions.create({ agent, cwd: dir, resume: { conversationId: ID } });
    assert.equal(created[0]!.executable, bin);
    assert.deepEqual(created[0]!.args, args);
    assert.deepEqual(session.resume, { conversationId: ID });
    assert.equal(session.delivery, undefined);
  }
});

test("launchers are matched to their harness by name", () => {
  assert.equal(titleHarness("/x/claude"), "claude");
  assert.equal(titleHarness("/x/claude-2"), "claude");
  assert.equal(titleHarness("C:\\x\\claude.cmd"), "claude");
  assert.equal(titleHarness("/x/codex"), "codex");
  assert.equal(titleHarness("/x/claudette"), undefined);
  const { sessions, created } = setup("/usr/bin/vibe");
  sessions.create({ agent: "vibe", cwd: process.cwd() });
  assert.deepEqual(created[0]!.args, []);
  assert.equal(created[0]!.env.SWITCHBOARD_TITLE_FILE, undefined);
});

test("a resume refuses prompts, task bindings and mode-changing arguments", () => {
  const { sessions, created } = setup("/usr/local/bin/claude");
  const resume = { conversationId: ID };
  assert.throws(() => sessions.create({ agent: "claude", cwd: dir, resume, initialPrompt: "hi" }), /no initial prompt/);
  assert.throws(() => sessions.create({ agent: "claude", cwd: dir, resume, extraArgs: ["--print", "x"] }), /only startup options/);
  sessions.create({ agent: "claude", cwd: dir, resume, extraArgs: ["--model", "opus"] });
  assert.deepEqual(created[0]!.args.slice(0, 4), ["--model", "opus", "--resume", ID]);
});

test("a Pi task's tool list becomes an allow list on every task server; other harnesses get none", () => {
  const binding = { tools: ["report_result", "search"], servers: [{ name: "switchboard" }, { name: "jobs" }] };
  assert.deepEqual(toolPolicyFor("pi", binding)!.allow, ["switchboard.report_result", "switchboard.search", "jobs.report_result", "jobs.search"]);
  assert.equal(toolPolicyFor("claude-code", binding), undefined);
  assert.equal(toolPolicyFor("pi", { servers: binding.servers }), undefined);
});
