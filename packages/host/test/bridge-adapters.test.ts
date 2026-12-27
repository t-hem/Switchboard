// Bridge adapter discovery over the installed harness-bridge package, and the probe cache.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeAdapters, bundledAdapterRoot } from "../src/bridge/adapters.js";

test("the package's adapters are discovered and claim their executables by basename", () => {
  const b = new BridgeAdapters(() => process.env);
  assert.ok(fs.existsSync(bundledAdapterRoot()));
  const ids = b.discovery.adapters.map((a) => a.manifest.id).sort();
  for (const id of ["claude-code", "pi", "sample"]) assert.ok(ids.includes(id), `${id} in ${ids}`);
  assert.equal(b.forExecutable("/home/x/.local/bin/claude")?.manifest.id, "claude-code");
  assert.equal(b.forExecutable("/usr/bin/pi")?.manifest.id, "pi");
  assert.equal(b.forExecutable("/usr/bin/nothing-claims-this"), null);
});

test("probes are cached per executable and redone when the file changes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-bridge-"));
  try {
    const exe = path.join(dir, "sample-harness");
    fs.writeFileSync(exe, "#!/bin/sh\necho 'sample-harness 1.2.0'\n", { mode: 0o755 });
    const b = new BridgeAdapters(() => process.env);
    const first = await b.probe(exe);
    assert.equal(first?.adapter, "sample");
    assert.equal(first?.installed, true);
    assert.equal(first?.version, "1.2.0");
    assert.strictEqual(b.probe(exe), b.probe(exe), "cached");
    const before = b.probe(exe);
    fs.writeFileSync(exe, "#!/bin/sh\necho 'sample-harness 1.3.0'\n", { mode: 0o755 });
    fs.utimesSync(exe, new Date(), new Date(Date.now() + 5000));
    assert.notStrictEqual(b.probe(exe), before, "re-probed after the file changed");
    assert.equal((await b.probe(exe))?.version, "1.3.0");
    const missing = await b.probe(path.join(dir, "sub", "claude"));
    assert.equal(missing?.adapter, "claude-code");
    assert.equal(missing?.installed, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a failed probe is not kept: a launch asks again at once, a status read after a while", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-bridge-"));
  try {
    // The file itself never changes, like a wrapper that was slow once.
    const exe = path.join(dir, "sample-harness");
    fs.writeFileSync(exe, `#!/bin/sh\n[ -e "${dir}/ok" ] && echo 'sample-harness 1.2.0' || exit 1\n`, { mode: 0o755 });
    const b = new BridgeAdapters(() => process.env);
    const pending = b.probe(exe);
    assert.strictEqual(b.probe(exe, undefined, true), pending, "a launch joins a probe already running");
    assert.equal((await pending)?.installed, false);
    fs.writeFileSync(path.join(dir, "ok"), "");
    assert.strictEqual(b.probe(exe), pending, "status reads do not probe every time");
    assert.equal((await b.probe(exe, undefined, true))?.installed, true);
    assert.equal((await b.probe(exe))?.installed, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("an agent can name its adapter when its cmd wraps a harness under another name", async () => {
  const { parseAgentsPayload } = await import("../src/agentsvalidate.ts");
  const ok = parseAgentsPayload({ updatedAt: 1, agents: { "claude 2": { cmd: "claude-2", adapter: "claude-code" } } });
  assert.ok(ok.ok && ok.value.agents["claude 2"]!.adapter === "claude-code");
  assert.equal(parseAgentsPayload({ updatedAt: 1, agents: { x: { cmd: "x", adapter: "../evil" } } }).ok, false);
  const { BridgeAdapters } = await import("../src/bridge/adapters.ts");
  const b = new BridgeAdapters(() => process.env);
  assert.equal(b.forExecutable("/usr/local/bin/claude-2"), null);
  assert.equal(b.forExecutable("/usr/local/bin/claude-2", "claude-code")?.manifest.id, "claude-code");
  assert.equal(b.forExecutable("/usr/local/bin/claude-2", "nope"), null);
});
