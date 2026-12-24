import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// bridge-v1: the session runs under a Harness Bridge adapter. Its deliveries are forwarded by the
// task controller to the worker's POST /sessions/:id/deliveries rather than claimed in-harness.
export const deliveryAdapters = ["pi-v1","vibe-v1","codex-v1","claude-v1","bridge-v1"] as const;
export type DeliveryAdapter = typeof deliveryAdapters[number];
export function isDeliveryAdapter(value: unknown): value is DeliveryAdapter {
  return deliveryAdapters.some(adapter => value === adapter);
}
export function adapterFile(name:string) {
  return fileURLToPath(new URL("../../adapters/"+name, import.meta.url));
}
export function vibePython(executable:string):string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(executable, "r");
    const bytes = Buffer.alloc(512);
    const n = fs.readSync(fd,bytes,0,bytes.length,0);
    const match = /^#!(\/[^\n\r ]*\/python[0-9.]*)\r?\n/.exec(bytes.toString("utf8",0,n));
    if (match && fs.existsSync(path.join(path.dirname(match[1]!),"vibe-app-server"))) return match[1];
  } catch { /* Unavailable executables have no adapter. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

const versions = new Map<string, { stamp:number, version:string }>();
export function harnessVersion(executable:string):string {
  try {
    const stamp = fs.statSync(fs.realpathSync(executable)).mtimeMs;
    const cached = versions.get(executable);
    if (cached?.stamp === stamp) return cached.version;
    const version = execFileSync(executable, ["--version"], {
      encoding:"utf8", timeout:2000, stdio:["ignore","pipe","ignore"]
    }).trim();
    versions.set(executable, {stamp,version});
    return version;
  } catch { return ""; }
}
