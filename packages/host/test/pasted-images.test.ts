import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { imageExtension, savePastedImage } from "../src/pasted-images.js";

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);

test("an image's type comes from its bytes", () => {
  assert.equal(imageExtension(png), "png");
  assert.equal(imageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "jpg");
  assert.equal(imageExtension(Buffer.from("GIF89a...")), "gif");
  assert.equal(imageExtension(Buffer.from("RIFF1234WEBPVP8 ")), "webp");
  for (const other of ["", "<svg></svg>", "RIFF1234WAVE", "#!/bin/sh"]) assert.equal(imageExtension(Buffer.from(other)), null);
});

test("a pasted image is saved privately; old pastes go and other files stay", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sw-paste-"));
  try {
    const dir = path.join(root, "pasted-images");
    const first = await savePastedImage(dir, png);
    assert.ok(first);
    assert.deepEqual(fs.readFileSync(first), png);
    if (process.platform !== "win32") assert.equal(fs.statSync(first).mode & 0o777, 0o600);
    fs.writeFileSync(path.join(dir, "mine.png"), "keep");
    const week = 7 * 24 * 60 * 60 * 1000;
    const second = await savePastedImage(dir, png, Date.now() + week / 2);
    assert.ok(second && fs.existsSync(first), "a recent paste is kept");
    const third = await savePastedImage(dir, png, Date.now() + week + 60_000);
    assert.ok(third);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["mine.png", path.basename(third)].sort());
    assert.equal(await savePastedImage(dir, Buffer.from("not an image")), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
