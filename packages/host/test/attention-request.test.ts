// What an agent asks of the operator through Relay's request_attention: set, dismissed, replaced
// and cleared over HTTP, and saved with the session so a daemon restart keeps a dismissal.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-attn-"));
process.env.SWITCHBOARD_DIR = dir;
const { SessionManager } = await import("../src/sessions.ts");
const { buildServer } = await import("../src/server.ts");
const { ClaimRegistry } = await import("../src/claim.ts");
import type { SessionBackend } from "../src/backends/types.ts";
import type { Session } from "../src/types.ts";

test("an attention request lasts until it is cleared, and a dismissal applies to one request only", async () => {
  let exit: (code: number | null) => void = () => undefined;
  let saved: Session | undefined;
  let failSave = false;
  const backend: SessionBackend = {
    name: "tmux", persistent: true,
    create: () => ({ pid: 1, onData: () => undefined, onExit: (cb) => { exit = cb; }, write: () => undefined, resize: () => undefined, signal: () => undefined, disconnect: () => undefined }),
    save: (s) => { if (failSave) throw new Error("disk full"); saved = structuredClone(s); },
  };
  const hostConfig = { port: 1, token: "t", hostLabel: "test", scrollbackBytes: 4096, workspaceRoots: [] };
  const registry = { list: () => [], resolved: () => ({ args: [] }), executablePath: () => "/bin/true", env: {}, config: { updatedAt: 0, agents: {} } };
  const sessions = new SessionManager(hostConfig as never, registry as never, { add: () => undefined, remove: () => undefined } as never, backend);
  const app = await buildServer({ hostConfig, registry, sessions, ledger: { orphans: () => [], list: () => [] }, claims: new ClaimRegistry(), version: "test" } as never);
  try {
    const s = await sessions.createSession({ agent: "x", cwd: dir });
    const call = async (method: "PUT" | "DELETE" | "POST", body?: object, suffix = "", token = "t", id = s.id) =>
      (await app.inject({ method, url: `/sessions/${id}/attention-request${suffix}`, headers: { authorization: `Bearer ${token}` }, ...(body && { payload: body }) })).statusCode;
    const shown = async () => ((await app.inject({ method: "GET", url: "/sessions", headers: { authorization: "Bearer t" } })).json() as Session[])[0]!.attentionRequest;
    const first = { id: "r1", reason: "Restart admin and runtime", since: 1000 };

    assert.equal(await call("DELETE"), 204, "nothing to clear");
    assert.equal(await call("PUT", first, "", "wrong"), 401);
    assert.equal(await call("PUT", first, "", "t", "nope"), 404);
    for (const bad of [{ ...first, id: "" }, { ...first, reason: " " }, { ...first, reason: "x".repeat(2001) }, { ...first, since: "2026-12-26" }])
      assert.equal(await call("PUT", bad), 400);
    assert.equal(await shown(), undefined);

    assert.equal(await call("PUT", first), 204);
    assert.deepEqual(await shown(), first);
    assert.equal(await call("POST", { id: "r0" }, "/dismiss"), 409, "not the open request");
    failSave = true;
    assert.equal(await call("POST", { id: "r1" }, "/dismiss"), 500);
    failSave = false;
    assert.deepEqual(await shown(), first, "an unsaved dismissal is not shown");

    assert.equal(await call("POST", { id: "r1" }, "/dismiss"), 204);
    const { dismissedAt } = (await shown())!;
    assert.equal(typeof dismissedAt, "number");
    assert.equal(saved?.attentionRequest?.dismissedAt, dismissedAt, "saved for the next daemon");
    assert.equal(await call("PUT", first), 204);
    assert.equal(await call("POST", { id: "r1" }, "/dismiss"), 204);
    assert.equal((await shown())!.dismissedAt, dismissedAt, "a repeat keeps the dismissal");

    const second = { id: "r2", reason: "Which port?", since: 2000 };
    assert.equal(await call("PUT", second), 204);
    assert.equal(await call("POST", { id: "r1" }, "/dismiss"), 409, "an old dismissal leaves the newer request");
    assert.deepEqual(await shown(), second);
    assert.equal(await call("DELETE"), 204);
    assert.equal(await shown(), undefined);

    assert.equal(await call("PUT", second), 204);
    exit(0);
    assert.equal(await shown(), undefined, "it ends with the terminal");
    assert.equal(await call("PUT", second), 409);
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
