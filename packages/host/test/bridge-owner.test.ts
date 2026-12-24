// BridgeOwner against a fake binding speaking the JSONL protocol over a Unix socket.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const { BridgeOwner } = await import("../src/bridge/owner.ts");

const snapshot = { conversationId: "c1", title: "t", ready: true, profile: null, attention: [], seq: 0 };

async function fakeBinding(t: test.TestContext, failSubscribes: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-owner-"));
  const socket = path.join(dir, "b.sock");
  const state = { subscribes: 0, open: new Set<net.Socket>(), seq: 0 };
  const server = net.createServer((conn) => {
    state.open.add(conn);
    conn.on("close", () => state.open.delete(conn));
    let buf = "";
    conn.on("data", (d) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const f = JSON.parse(buf.slice(0, i)) as { requestId: string; op: string };
        buf = buf.slice(i + 1);
        const reply = (body: Record<string, unknown>) => conn.write(JSON.stringify({ requestId: f.requestId, ...body }) + "\n");
        if (f.op === "hello") reply({ ok: true, result: { bridgeMajor: 1, session: { id: "s1", generation: 1 }, capabilities: [] } });
        else if (f.op === "subscribe") {
          if (state.subscribes++ < failSubscribes) reply({ ok: false, error: { code: "internal", message: "not yet", retryable: true } });
          else reply({ ok: true, result: { seq: state.seq, snapshot } });
        } else if (f.op === "snapshot") reply({ ok: true, result: snapshot });
      }
    });
  });
  await new Promise<void>((r) => server.listen(socket, r));
  const emit = (type: string, data: Record<string, unknown>) => {
    const seq = ++state.seq;
    for (const c of state.open) c.write(JSON.stringify({ event: { id: `e${seq}`, seq, type, data, at: new Date().toISOString() } }) + "\n");
  };
  const owner = new BridgeOwner({ socket, label: "t", onChange() {}, alive: () => true });
  t.after(() => { owner.close(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const deadline = Date.now() + 5000;
  while (!(owner.connected && owner.state.ready) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  return { owner, state, emit };
}

const until = async (ok: () => boolean) => {
  const deadline = Date.now() + 3000;
  while (!ok() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
};

test("a subscribe failure closes that connection and the retry connects once", async (t) => {
  const { owner, state } = await fakeBinding(t, 1);
  assert.ok(owner.connected, "owner connected after the retry");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(state.subscribes, 2, "one failed subscribe, one retry, no extra loop");
  assert.equal(state.open.size, 1, "the failed connection was closed");
});

test("turn.failed sets the stall and the next turn.started clears it", async (t) => {
  const { owner, emit } = await fakeBinding(t, 0);
  emit("turn.failed", { error: { code: "rate_limit", message: "slow down" } });
  await until(() => !!owner.state.stall);
  assert.equal(owner.state.stall?.stopReason, "rate_limit");
  assert.equal(owner.state.stall?.message, "slow down");
  emit("turn.started", {});
  await until(() => owner.state.stall === null);
  assert.equal(owner.state.stall, null);
});
