import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Images pasted into the web client's terminal.
 *
 * A harness reads the clipboard of the machine it runs on, which is rarely the one the operator is
 * sitting at. So the browser uploads the image and pastes the path of the saved file instead, and
 * the harness attaches it the way it would a file dragged into its terminal.
 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** The extension for an image type harnesses accept, read from the bytes: the name must not lie. */
export function imageExtension(bytes: Buffer): "png" | "jpg" | "gif" | "webp" | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "jpg";
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return "gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
  return null;
}

/** Save one image readable by this user alone, and drop those past keeping. Null: not an image. */
export async function savePastedImage(dir: string, bytes: Buffer, now = Date.now()): Promise<string | null> {
  const extension = imageExtension(bytes);
  if (!extension) return null;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of await fs.readdir(dir)) {
    // Only names this function writes.
    if (!/^paste-[0-9a-f-]{36}\.(png|jpg|gif|webp)$/.test(name)) continue;
    const old = path.join(dir, name);
    const stat = await fs.stat(old).catch(() => null);
    if (stat && now - stat.mtimeMs > KEEP_MS) await fs.rm(old, { force: true });
  }
  const file = path.join(dir, `paste-${randomUUID()}.${extension}`);
  await fs.writeFile(file, bytes, { mode: 0o600, flag: "wx" });
  return file;
}
