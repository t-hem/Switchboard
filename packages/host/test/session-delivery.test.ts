import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";

import { SessionDeliveryError, registerSessionDelivery, type SessionReceipt } from "../src/session-delivery.ts";

// POST /sessions/:id/deliveries goes to the session's Bridge binding, or fails with 409.

const HOST = "host-token-host-token-host-token";
const receipt = (id: string, session: string): SessionReceipt => ({ id, session, mode: "active", state: "queued", reason: null, created: 1 });

async function app() {
  const sent: unknown[] = [];
  const server = Fastify();
  await server.register(async (api) => registerSessionDelivery(api, {
    bridgeDeliver: (id, body) => id === "bridged" ? (sent.push(body), Promise.resolve(receipt("d1", id)))
      : id === "busy" ? Promise.reject(new SessionDeliveryError("Too many", 429)) : null,
    bridgeReceipt: (id, delivery) => id === "bridged" ? Promise.resolve(delivery === "d1" ? receipt("d1", id) : undefined) : null,
  }, HOST));
  return { server, sent };
}
const auth = { authorization: "Bearer " + HOST };
const body = { content: "hello", idempotencyKey: "k1" };

test("deliveries need the host token", async () => {
  const { server } = await app();
  for (const headers of [{}, { authorization: "Bearer wrong" }])
    assert.equal((await server.inject({ method: "POST", url: "/sessions/bridged/deliveries", headers, payload: body })).statusCode, 401);
});

test("a Bridge session takes the delivery and serves its receipt", async () => {
  const { server, sent } = await app();
  const r = await server.inject({ method: "POST", url: "/sessions/bridged/deliveries", headers: auth, payload: { ...body, mode: "immediate", interrupt: true } });
  assert.equal(r.statusCode, 202);
  assert.equal(r.json().id, "d1");
  assert.deepEqual(sent, [{ content: "hello", idempotencyKey: "k1", mode: "immediate", interrupt: true }]);
  assert.equal((await server.inject({ url: "/sessions/bridged/deliveries/d1", headers: auth })).json().state, "queued");
  assert.equal((await server.inject({ url: "/sessions/bridged/deliveries/nope", headers: auth })).statusCode, 404);
});

test("content as large as a task request is accepted, whatever its JSON escaping adds", async () => {
  const { server } = await app();
  const post = (content: string) => server.inject({ method: "POST", url: "/sessions/bridged/deliveries", headers: auth, payload: { ...body, content } });
  assert.equal((await post("\u0001".repeat(65536))).statusCode, 202);
  assert.equal((await post("x".repeat(65537))).statusCode, 400);
});

test("a session without a delivering binding refuses with 409, and errors keep their status", async () => {
  const { server } = await app();
  assert.equal((await server.inject({ method: "POST", url: "/sessions/plain/deliveries", headers: auth, payload: body })).statusCode, 409);
  assert.equal((await server.inject({ method: "POST", url: "/sessions/busy/deliveries", headers: auth, payload: body })).statusCode, 429);
  assert.equal((await server.inject({ method: "POST", url: "/sessions/bridged/deliveries", headers: auth, payload: { content: "" } })).statusCode, 400);
  assert.equal((await server.inject({ url: "/sessions/plain/deliveries/x", headers: auth })).statusCode, 404);
});
