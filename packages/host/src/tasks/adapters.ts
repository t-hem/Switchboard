import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const deliveryAdapters = ["pi-v1","vibe-v1"] as const;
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
