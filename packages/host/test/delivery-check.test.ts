import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runDeliveryCheck } from "../src/delivery/check.ts";
import { DeliveryFixture } from "../src/delivery/fixture.ts";
import { BUILT_IN_VERIFIED, DeliveryVersions, gatedAdapter, parseVersion } from "../src/delivery/versions.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "sb-delivery-"));

test("installed versions are read from each harness's --version output", () => {
  assert.equal(parseVersion("codex-cli 0.177.4"), "0.177.4");
  assert.equal(parseVersion("2.1.347 (Claude Code)"), "2.1.347");
  assert.equal(parseVersion("vibe 3.2.3"), "3.2.3");
  assert.equal(parseVersion(""), null);
  assert.equal(gatedAdapter("codex"), "codex-v1");
  assert.equal(gatedAdapter("pi"), undefined);
});

test("a version is verified by the built-in list or a local pass, and a local failure wins", () => {
  const versions = DeliveryVersions.in(tmp());
  const builtIn = BUILT_IN_VERIFIED["codex-v1"][0]!;
  assert.equal(versions.status("codex-v1", builtIn).status, "verified");
  assert.equal(versions.status("codex-v1", "9.9.9").status, "unverified");
  assert.equal(versions.status("codex-v1", null).status, "unverified");
  versions.record("codex-v1", "9.9.9", { passed: true, at: 1, detail: "" });
  assert.equal(versions.status("codex-v1", "9.9.9").status, "verified");
  assert.ok(versions.status("codex-v1", "1.0.0").verifiedVersions.includes("9.9.9"));
  versions.record("codex-v1", builtIn, { passed: false, at: 2, detail: "broke here" });
  const failed = versions.status("codex-v1", builtIn);
  assert.equal(failed.status, "failed");
  assert.equal(failed.lastCheck?.detail, "broke here");
  // Another adapter is unaffected.
  assert.equal(versions.status("claude-v1", "9.9.9").status, "unverified");
});

test("the fixture hands out one delivery to an idle, authorised adapter and needs both pieces of evidence", async () => {
  const fixture = new DeliveryFixture((_url, _body, res) => { res.writeHead(200).end("{}"); return true; });
  const origin = await fixture.start();
  const post = (op: string, body: unknown, token = fixture.token) => fetch(`${origin}/task-delivery/${op}`, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    assert.equal((await post("claim", { idle: true }, "wrong")).status, 401);
    assert.equal((await post("claim", { idle: false })).status, 204);
    const item = await (await post("claim", { idle: true })).json() as { id: string; content: string };
    assert.equal(item.id, fixture.delivery.id);
    assert.equal((await post("claim", { idle: true })).status, 204, "one delivery only");
    await post("ack", { id: item.id, receipt: "fixture-receipt", outcome: "delivered" });
    assert.equal(fixture.passed, false, "an ack without the model seeing the text is not a pass");
    await fetch(`${origin}/v1/responses`, { method: "POST", body: JSON.stringify({ input: item.content }) });
    assert.equal(fixture.passed, true);
  } finally {
    await fixture.stop();
  }
});

const hasTmux = (() => { try { execFileSync("tmux", ["-V"]); return true; } catch { return false; } })();

test("a harness that never delivers fails the check, and the failure is recorded", { skip: !hasTmux }, async () => {
  const dir = tmp();
  const fake = path.join(dir, "codex");
  // Reports a version, then exits for anything else: no thread, no turn, no ack.
  fs.writeFileSync(fake, '#!/bin/sh\n[ "$1" = "--version" ] && { echo "codex-cli 8.8.8"; exit 0; }\nexit 3\n', { mode: 0o755 });
  const versions = DeliveryVersions.in(dir);
  const result = await runDeliveryCheck({ adapter: "codex-v1", executable: fake, agentEnv: { PATH: process.env.PATH }, versions, timeoutMs: 8000 });
  assert.equal(result.passed, false);
  assert.equal(result.version, "8.8.8");
  assert.equal(versions.status("codex-v1", "8.8.8").status, "failed");
});
