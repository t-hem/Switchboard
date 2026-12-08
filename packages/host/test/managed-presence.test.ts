import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { ManagedPresence } from "../src/tasks/presence.js";
import type { Session } from "../src/types.js";

test("presence retries stable events in order across worker restarts", async () => {
  const temp = mkdtempSync(path.join(tmpdir(), "sw-presence-")),
    file = path.join(temp, "presence.sqlite");
  const receiver = Fastify(),
    received: { event: string; eventId: string }[] = [];
  receiver.post("/", async (req, reply) => {
    assert.equal(req.headers.authorization, "Bearer fixture");
    received.push(req.body as (typeof received)[number]);
    return reply.code(received.length === 1 ? 503 : 204).send();
  });
  const endpoint = { url: await receiver.listen({ port: 0, host: "127.0.0.1" }), token: "fixture" };
  let journal = new ManagedPresence(file, endpoint, "worker");
  try {
    const session: Session = {
      id: "session",
      agent: "pi",
      cwd: "/tmp",
      label: "task",
      status: "running",
      exitCode: null,
      pid: 10,
      cols: 80,
      rows: 24,
      createdAt: 1,
      lastOutputAt: 1,
      idempotencyKey: "attempt",
      managed: { source: "jobs", taskId: "one", kind: "temporary" },
    };
    journal.observe({ ...session, recovery: "owner unreachable" });
    journal.observe({ ...session, managed: undefined });
    await journal.tick();
    assert.equal(received.length, 0);
    journal.observe(session);
    await journal.tick();
    await journal.close();
    journal = new ManagedPresence(file, endpoint, "worker");
    journal.observe(session);
    journal.observe({ ...session, status: "exited" });
    await journal.tick();
    assert.equal(received.length, 1);
    const db = new DatabaseSync(file);
    db.exec("UPDATE presence_events SET due=0");
    db.close();
    await journal.tick();
    await journal.tick();
    await journal.tick();
    assert.deepEqual(
      received.map((e) => e.event),
      ["register", "register", "disconnect"],
    );
    assert.deepEqual(received[0], received[1]);
    assert.deepEqual(journal.exit("attempt"), { id: "session", idempotencyKey: "attempt", status: "exited" });
  } finally {
    await journal.close();
    await receiver.close();
    rmSync(temp, { recursive: true, force: true });
  }
});
