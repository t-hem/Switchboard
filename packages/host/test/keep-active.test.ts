import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KeepActive, KeepInputError, parseKeep } from "../src/persistence.ts";
import type { Session } from "../src/types.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-keep-"));
const conv = "11111111-aaaa-bbbb-cccc-000000000001";
const entry = { harness: "claude", agent: "claude", cwd: dir, label: "kept" };

function fakeSessions() {
  const list: Session[] = [];
  const launches: { agent: string; resume?: { conversationId: string }; idempotencyKey?: string }[] = [];
  let fail: string | null = null;
  const api = {
    list: () => list,
    createSession: async (o: { agent: string; cwd: string; resume?: { conversationId: string }; idempotencyKey?: string }) => {
      launches.push(o);
      if (fail) throw new Error(fail);
      const s = { id: "s" + launches.length, agent: o.agent, cwd: o.cwd, status: "running", exitCode: null } as unknown as Session;
      list.push(s);
      return s;
    },
  };
  return { api, list, launches, setFail: (m: string | null) => { fail = m; } };
}
const settle = () => new Promise((r) => setImmediate(r));

test("input is validated", () => {
  assert.throws(() => parseKeep("bad id", entry), KeepInputError);
  assert.throws(() => parseKeep(conv, { ...entry, cwd: "relative" }), KeepInputError);
  assert.throws(() => parseKeep(conv, { ...entry, extra: 1 }), KeepInputError);
  assert.deepEqual(parseKeep(conv, entry), { conversationId: conv, ...entry });
  assert.deepEqual(parseKeep(conv, { ...entry, harness: "claude-code", label: null }), { conversationId: conv, harness: "claude", agent: "claude", cwd: dir });
});

test("restores a missing conversation, then reports it running and follows a /clear", async () => {
  const f = fakeSessions();
  const file = path.join(dir, "a.json");
  const keep = new KeepActive(file, f.api, () => true);
  keep.put(parseKeep(conv, entry));
  await keep.reconcile(1000); await settle();
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0]!.resume!.conversationId, conv);
  assert.equal(keep.get(conv)!.state, "restoring");
  assert.equal(keep.get(conv)!.sessionId, "s1");

  f.list[0]!.conversation = { harness: "claude", profile: "", id: conv };
  await keep.reconcile(2000);
  assert.equal(keep.get(conv)!.state, "running");

  const next = "22222222-aaaa-bbbb-cccc-000000000002";
  f.list[0]!.conversation = { harness: "claude", profile: "", id: next };
  await keep.reconcile(3000);
  assert.equal(keep.get(conv), undefined);
  assert.equal(keep.get(next)!.state, "running");
  assert.equal(f.launches.length, 1, "following never launches");

  const reloaded = new KeepActive(file, f.api, () => true);
  assert.deepEqual(reloaded.list().map((e) => e.conversationId), [next], "the catalog survives a restart");
});

test("skips an entry a running session already shows; no launch", async () => {
  const f = fakeSessions();
  f.list.push({ id: "relay-launched", status: "running", conversation: { harness: "claude", profile: "", id: conv } } as unknown as Session);
  const keep = new KeepActive(path.join(dir, "b.json"), f.api, () => true);
  keep.put(parseKeep(conv, entry));
  await keep.reconcile(1000);
  assert.equal(f.launches.length, 0);
  assert.deepEqual([keep.get(conv)!.state, keep.get(conv)!.sessionId], ["running", "relay-launched"]);
});

test("failures back off, then fail; a repeated PUT retries", async () => {
  const f = fakeSessions();
  f.setFail("No such conversation");
  const keep = new KeepActive(path.join(dir, "c.json"), f.api, () => true);
  keep.put(parseKeep(conv, entry));
  let now = 1000;
  await keep.reconcile(now); await settle();
  assert.equal(keep.get(conv)!.state, "waiting");
  assert.equal(keep.get(conv)!.detail, "No such conversation");
  await keep.reconcile(now + 1000); await settle();
  assert.equal(f.launches.length, 1, "backing off");
  for (let i = 0; i < 10; i++) { now += 3_600_000; await keep.reconcile(Date.now() + now); await settle(); }
  assert.equal(keep.get(conv)!.state, "failed");
  const tries = f.launches.length;
  assert.equal(tries, 5);
  f.setFail(null);
  keep.put(parseKeep(conv, entry));
  await keep.reconcile(Date.now() + now); await settle();
  assert.equal(f.launches.length, tries + 1);
  assert.equal(keep.get(conv)!.state, "restoring");
});

test("an unavailable agent waits without launching", async () => {
  const f = fakeSessions();
  const keep = new KeepActive(path.join(dir, "d.json"), f.api, () => false);
  keep.put(parseKeep(conv, entry));
  await keep.reconcile(1000);
  assert.equal(f.launches.length, 0);
  assert.match(keep.get(conv)!.detail!, /not available/);
  assert.equal(keep.delete(conv), true);
  assert.equal(keep.list().length, 0);
});

test("routes: GET with the subscriber token, PUT/DELETE with the host token only", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { default: websocket } = await import("@fastify/websocket");
  const { registerBridgeProxy } = await import("../src/bridge/proxy.ts");
  const f = fakeSessions();
  const keep = new KeepActive(path.join(dir, "e.json"), f.api, () => false);
  const app = Fastify();
  await app.register(websocket);
  const admin = "a".repeat(32), sub = "s".repeat(32);
  registerBridgeProxy(app, { tokens: () => [admin, sub], adminToken: () => admin, keep, sessions: f.api, env: () => process.env });
  t.after(() => app.close());
  const req = (method: string, url: string, token: string, payload?: unknown) =>
    app.inject({ method: method as "GET", url, headers: { authorization: "Bearer " + token }, ...(payload !== undefined && { payload: payload as object }) });
  assert.equal((await req("PUT", "/bridge/persistence/" + conv, sub, entry)).statusCode, 401);
  assert.equal((await req("PUT", "/bridge/persistence/" + conv, admin, { ...entry, cwd: "x" })).statusCode, 400);
  const put = await req("PUT", "/bridge/persistence/" + conv, admin, entry);
  assert.equal(put.statusCode, 200);
  assert.equal(put.json().conversationId, conv);
  const got = await req("GET", "/bridge/persistence", sub);
  assert.deepEqual(got.json().map((e: { conversationId: string }) => e.conversationId), [conv]);
  assert.equal((await req("DELETE", "/bridge/persistence/" + conv, sub)).statusCode, 401);
  assert.equal((await req("DELETE", "/bridge/persistence/" + conv, admin)).statusCode, 204);
  assert.equal((await req("DELETE", "/bridge/persistence/" + conv, admin)).statusCode, 404);
});

test("restart ends each kept session, awaits it, and resumes it at once; an unconfirmed end is left alone", async () => {
  const f = fakeSessions();
  const keep = new KeepActive(path.join(dir, "r.json"), f.api, () => true);
  const other = "33333333-aaaa-bbbb-cccc-000000000003";
  const idle = "44444444-aaaa-bbbb-cccc-000000000004";
  for (const [id, sid] of [[conv, "a"], [other, "b"]] as const)
    f.list.push({ id: sid, agent: "claude", cwd: dir, status: "running", conversation: { harness: "claude", profile: "", id } } as unknown as Session);
  keep.put(parseKeep(conv, entry)); keep.put(parseKeep(other, entry)); keep.put(parseKeep(idle, entry));
  await keep.reconcile(1000); await settle();
  assert.equal(f.launches.length, 1, "only the idle entry was restored");
  f.list.find((s) => s.id === "s1")!.status = "exited";
  const ended: string[] = [];
  const results = await keep.restart(async (id) => {
    if (id === "b") throw new Error("still running after SIGKILL");
    ended.push(id);
    f.list.find((s) => s.id === id)!.status = "exited";
  });
  await settle();
  const by = Object.fromEntries(results.map((r) => [r.conversationId, r]));
  assert.equal(by[conv]!.result, "restarting");
  assert.equal(by[other]!.result, "failed");
  assert.match(String(by[other]!.detail), /SIGKILL/);
  assert.equal(by[idle]!.result, "retrying");
  assert.deepEqual(ended, ["a"]);
  // Both the restarted and the retried entry are resumed by the kick, without the usual delay.
  const resumed = f.launches.slice(1).map((l) => l.resume!.conversationId).sort();
  assert.deepEqual(resumed, [conv, idle].sort());
  assert.equal(keep.get(other)!.state, "running", "the session that would not end keeps its entry");
});

test("restart route takes the host token only", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { default: websocket } = await import("@fastify/websocket");
  const { registerBridgeProxy } = await import("../src/bridge/proxy.ts");
  const f = fakeSessions();
  const keep = new KeepActive(path.join(dir, "rr.json"), f.api, () => true);
  const app = Fastify();
  await app.register(websocket);
  const admin = "a".repeat(32), sub = "s".repeat(32);
  registerBridgeProxy(app, { tokens: () => [admin, sub], adminToken: () => admin, keep, sessions: { ...f.api, kill: async () => {} }, env: () => process.env });
  t.after(() => app.close());
  const post = (token: string) => app.inject({ method: "POST", url: "/bridge/persistence/restart", headers: { authorization: "Bearer " + token } });
  assert.equal((await post(sub)).statusCode, 401);
  const ok = await post(admin);
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), []);
});

test("restart reports a session that ended on its own meanwhile as restarting, and restores it", async () => {
  const f = fakeSessions();
  const keep = new KeepActive(path.join(dir, "r2.json"), f.api, () => true);
  f.list.push({ id: "gone", agent: "claude", cwd: dir, status: "running", conversation: { harness: "claude", profile: "", id: conv } } as unknown as Session);
  keep.put(parseKeep(conv, entry));
  const results = await keep.restart(async (id) => {
    f.list.find((s) => s.id === id)!.status = "exited";
    throw Object.assign(new Error("Unknown session"), { status: 404 });
  });
  await settle();
  assert.equal(results[0]!.result, "restarting");
  assert.equal(f.launches.at(-1)?.resume?.conversationId, conv);
});
