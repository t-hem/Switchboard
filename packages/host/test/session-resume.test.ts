import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { SessionBackend, SessionHandle, SpawnRequest } from "../src/backends/types.ts";
import { SessionManager, resumeArgs } from "../src/sessions.ts";
import { adapterFile } from "../src/tasks/adapters.ts";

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

test("a Claude resume keeps its account launcher and title hook", () => {
  const { sessions, created } = setup("/usr/local/bin/claude-2");
  const session = sessions.create({ agent: "claude 2", cwd: dir, resume: { conversationId: ID } });
  assert.deepEqual(created[0]!.args.slice(0, 2), ["--resume", ID]);
  assert.equal(created[0]!.args[2], "--settings");
  assert.equal(created[0]!.initialPrompt, undefined);
  assert.deepEqual(session.resume, { conversationId: ID });
});

test("a Pi resume opens the session by ID, not the picker", () => {
  const { sessions, created } = setup("/usr/local/bin/pi");
  sessions.create({ agent: "pi", cwd: dir, resume: { conversationId: ID } });
  assert.deepEqual(created[0]!.args.slice(0, 3), ["--session", ID, "--extension"]);
});

test("a verified Codex resume goes through the delivery adapter", () => {
  const binary = path.join(dir, "codex");
  fs.writeFileSync(binary, "#!/bin/sh\necho codex-cli 0.177.4\n", { mode: 0o700 });
  const { sessions, created } = setup(binary, "tmux");
  const session = sessions.create({ agent: "codex", cwd: dir, resume: { conversationId: ID } });
  assert.deepEqual(created[0]!.args, [adapterFile("codex-delivery.mjs"), "--session", binary, "resume", ID]);
  assert.equal(session.delivery, "codex-v1");
});

test("a PTY already showing the conversation is returned instead of a second launch", () => {
  const { sessions, created } = setup("/usr/local/bin/claude-2");
  const first = sessions.create({ agent: "claude 2", cwd: dir, resume: { conversationId: ID } });
  execFileSync(process.execPath, [adapterFile("session-start-title.mjs"), "claude"], {
    input: JSON.stringify({ session_id: ID, source: "resume", hook_event_name: "SessionStart" }),
    env: { SWITCHBOARD_TITLE_FILE: created[0]!.env.SWITCHBOARD_TITLE_FILE!, CLAUDE_CONFIG_DIR: "/p/claude-2" },
  });
  assert.equal(sessions.get(first.id)!.conversation!.id, ID);
  assert.equal(sessions.liveConversation("claude 2", ID)!.id, first.id);
  assert.equal(sessions.create({ agent: "claude 2", cwd: dir, resume: { conversationId: ID } }).id, first.id);
  assert.equal(created.length, 1);
  // Another account's launcher is a different conversation store.
  assert.equal(sessions.liveConversation("claude", ID), null);
});

test("a resume refuses prompts, task bindings and mode-changing arguments", () => {
  const { sessions, created } = setup("/usr/local/bin/claude");
  const resume = { conversationId: ID };
  assert.throws(() => sessions.create({ agent: "claude", cwd: dir, resume, initialPrompt: "hi" }), /no initial prompt/);
  assert.throws(() => sessions.create({ agent: "claude", cwd: dir, resume, extraArgs: ["--print", "x"] }), /only startup options/);
  sessions.create({ agent: "claude", cwd: dir, resume, extraArgs: ["--model", "opus"] });
  assert.deepEqual(created[0]!.args.slice(0, 4), ["--model", "opus", "--resume", ID]);
});
