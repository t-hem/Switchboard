import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";

import { SessionDeliveries, registerSessionDelivery } from "../src/session-delivery.ts";

// Follow-up delivery to operator-launched PTYs: a token per PTY, an in-memory queue, and
// the same claim/ack receipts the task adapters already speak.

async function server(open = new Set(["pty1", "pty2"])) {
  const deliveries = new SessionDeliveries("host-token");
  const app = Fastify();
  await app.register(async (api) => registerSessionDelivery(api, { deliveries, acceptsDelivery: (id) => open.has(id) }, "host-token"));
  const call = async (method: "GET" | "POST", url: string, token: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as never, headers: { authorization: "Bearer " + token } });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  };
  return { deliveries, app, call, open };
}

test("a PTY's token is its own and never another PTY's", () => {
  const d = new SessionDeliveries("host-token");
  assert.equal(d.token("pty1"), d.token("pty1"));
  assert.notEqual(d.token("pty1"), d.token("pty2"));
  assert.notEqual(d.token("pty1"), new SessionDeliveries("other-host").token("pty1"));
  assert.ok(d.matches("pty1", d.token("pty1")));
  assert.ok(!d.matches("pty2", d.token("pty1")));
  assert.ok(!d.token("pty1").includes("host-token"));
});

test("queue, claim when idle, acknowledge, and read the receipt", async () => {
  const { deliveries, call } = await server();
  const t1 = deliveries.token("pty1");
  const r = await call("POST", "/sessions/pty1/deliveries", t1, { content: "Relay: wake up", idempotencyKey: "relay-1" });
  assert.equal(r.status, 202);
  assert.equal(r.body.state, "queued");
  // Retrying the same key returns the same receipt; changed content is a conflict.
  assert.equal((await call("POST", "/sessions/pty1/deliveries", t1, { content: "Relay: wake up", idempotencyKey: "relay-1" })).body.id, r.body.id);
  assert.equal((await call("POST", "/sessions/pty1/deliveries", t1, { content: "other", idempotencyKey: "relay-1" })).status, 409);

  assert.equal((await call("POST", "/sessions/pty1/delivery/claim", t1, { idle: false })).status, 204);
  const claimed = (await call("POST", "/sessions/pty1/delivery/claim", t1, { idle: true })).body;
  assert.equal(claimed.content, "Relay: wake up");
  assert.equal((await call("GET", `/sessions/pty1/deliveries/${r.body.id}`, t1)).body.state, "uncertain");
  assert.equal((await call("POST", "/sessions/pty1/delivery/ack", t1, { id: claimed.id, receipt: "stale", outcome: "delivered" })).status, 409);
  assert.equal((await call("POST", "/sessions/pty1/delivery/ack", t1, { id: claimed.id, receipt: claimed.receipt, outcome: "delivered" })).status, 204);
  assert.equal((await call("GET", `/sessions/pty1/deliveries/${r.body.id}`, "host-token")).body.state, "delivered");
});

test("a deferred delivery is queued again, immediate goes first, and exit fails the rest", async () => {
  const { deliveries, call } = await server();
  const t1 = deliveries.token("pty1");
  await call("POST", "/sessions/pty1/deliveries", t1, { content: "first", idempotencyKey: "a" });
  await call("POST", "/sessions/pty1/deliveries", t1, { content: "urgent", idempotencyKey: "b", mode: "immediate" });
  const c = (await call("POST", "/sessions/pty1/delivery/claim", t1, { idle: true })).body;
  assert.equal(c.content, "urgent");
  await call("POST", "/sessions/pty1/delivery/ack", t1, { id: c.id, receipt: c.receipt, outcome: "deferred" });
  assert.equal((await call("POST", "/sessions/pty1/delivery/claim", t1, { idle: true })).body.content, "urgent");
  deliveries.close("pty1");
  const first = (await call("POST", "/sessions/pty1/deliveries", t1, { content: "first", idempotencyKey: "a" })).body;
  assert.equal(first.state, "failed");
});

test("tokens are checked per PTY, and the adapter routes refuse the host token", async () => {
  const { deliveries, call } = await server();
  const body = { content: "x", idempotencyKey: "k" };
  assert.equal((await call("POST", "/sessions/pty2/deliveries", deliveries.token("pty1"), body)).status, 401);
  assert.equal((await call("POST", "/sessions/pty2/deliveries", "wrong", body)).status, 401);
  assert.equal((await call("POST", "/sessions/pty2/deliveries", "host-token", body)).status, 202);
  assert.equal((await call("POST", "/sessions/pty2/delivery/claim", "host-token", { idle: true })).status, 401);
  assert.equal((await call("POST", "/sessions/pty2/delivery/claim", deliveries.token("pty2"), { idle: true })).status, 200);
});

test("a PTY without a delivery adapter fails the request instead of queueing it", async () => {
  const { deliveries, call } = await server(new Set());
  const r = await call("POST", "/sessions/pty1/deliveries", deliveries.token("pty1"), { content: "x", idempotencyKey: "k" });
  assert.equal(r.body.state, "failed");
  assert.match(r.body.reason, /no supported chat delivery adapter/);
  assert.equal((await call("POST", "/sessions/pty1/deliveries", deliveries.token("pty1"), { content: "", idempotencyKey: "k2" })).status, 400);
});
