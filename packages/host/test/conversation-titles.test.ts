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
function setup(executable = "/usr/local/bin/claude-2") {
  const created: SpawnRequest[] = [];
  const backend: SessionBackend = { name: "direct", persistent: false, create(r) { created.push(r); return fakeHandle(10 + created.length); } };
  const hostConfig = { port: 1, token: "t", hostLabel: "test", scrollbackBytes: 4096, workspaceRoots: [] };
  const registry = { resolved: () => ({ args: [] as string[] }), executablePath: () => executable, env: {}, config: { agents: {} } };
  const sessions = new SessionManager(hostConfig as never, registry as never, { add: () => undefined, remove: () => undefined } as never, backend);
  return { sessions, created };
}
function report(file: string, id: string, source: string, profile = "/p/claude-2") {
  // Run the real hook script, as Claude would.
  execFileSync(process.execPath, [adapterFile("claude-title.mjs")], {
    input: JSON.stringify({ session_id: id, source, hook_event_name: "SessionStart" }),
    env: { SWITCHBOARD_TITLE_FILE: file, CLAUDE_CONFIG_DIR: profile },
  });
}

test("only Claude launchers are given the title hook", () => {
  assert.equal(titleHarness("/x/claude"), "claude");
  assert.equal(titleHarness("/x/claude-2"), "claude");
  assert.equal(titleHarness("C:\\x\\claude.cmd"), "claude");
  assert.equal(titleHarness("/x/codex"), undefined);
  assert.equal(titleHarness("/x/claudette"), undefined);
  const { sessions, created } = setup("/usr/bin/codex");
  sessions.create({ agent: "codex", cwd: process.cwd() });
  assert.ok(!created[0]!.args.includes("--settings"));
  assert.equal(created[0]!.env.SWITCHBOARD_TITLE_FILE, undefined);
});

test("a named conversation loses its title on /clear and regains it on /resume", () => {
  const { sessions, created } = setup();
  const s = sessions.create({ agent: "claude 2", cwd: process.cwd() });
  const req = created[0]!;
  const file = req.env.SWITCHBOARD_TITLE_FILE!;
  const settings = JSON.parse(fs.readFileSync(req.args[req.args.indexOf("--settings") + 1]!, "utf8"));
  assert.equal(settings.hooks.SessionStart[0].hooks[0].args[0], adapterFile("claude-title.mjs"));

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
