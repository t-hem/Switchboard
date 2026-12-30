import path from "node:path";
import type { TaskRequest } from "./intake.js";

export type HttpServer = { name: string; transport: "http"; url: string; headers?: Record<string, string> };
export type LaunchRequest = {
  id?: string;
  harness: string;
  model?: string;
  cwd?: string;
  label?: string;
  prompt?: string;
  mcpServers?: HttpServer[];
  tools?: string[];
  /** A sandbox profile of the worker (host.json sandboxes). The task runs in it or not at all. */
  sandbox?: string;
  idempotencyKey?: string;
};

export function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
export const toolName = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("\0");

export const validExternalId = (v: unknown): v is string => text(v) && v.length <= 256;

export function parseLaunchRequest(body: unknown): TaskRequest | undefined {
  if (
    !object(body) ||
    !Object.keys(body).every((k) =>
      ["id", "harness", "model", "cwd", "label", "prompt", "mcpServers", "tools", "sandbox", "idempotencyKey"].includes(k),
    ) ||
    (body.id !== undefined && !validExternalId(body.id)) ||
    !toolName(body.harness) ||
    (body.prompt !== undefined && !text(body.prompt))
  )
    return;
  for (const k of ["label", "idempotencyKey"] as const)
    if (body[k] !== undefined && (!text(body[k]) || body[k].length > 256)) return;
  if (body.cwd !== undefined && (!text(body.cwd) || !path.posix.isAbsolute(body.cwd))) return;
  if (
    body.model !== undefined &&
    (typeof body.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,255}$/.test(body.model))
  )
    return;
  if (body.sandbox !== undefined && (typeof body.sandbox !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(body.sandbox))) return;
  if (body.tools !== undefined && (!Array.isArray(body.tools) || !body.tools.every(toolName))) return;
  if (body.mcpServers !== undefined) {
    if (!Array.isArray(body.mcpServers) || body.mcpServers.length > 16) return;
    const names = new Set(["switchboard"]);
    for (const s of body.mcpServers) {
      if (
        !object(s) ||
        !toolName(s.name) ||
        names.has(s.name) ||
        s.transport !== "http" ||
        typeof s.url !== "string"
      )
        return;
      names.add(s.name);
      try {
        const url = new URL(s.url);
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          return;
        if (s.headers !== undefined) {
          if (!object(s.headers)) return;
          for (const [k, v] of Object.entries(s.headers)) {
            if (
              typeof v !== "string" ||
              /^(host|connection|content-length|transfer-encoding|upgrade|proxy-.*)$/i.test(k)
            )
              return;
            new Headers([[k, v]]);
          }
        }
      } catch {
        return;
      }
    }
  }
  const { id, prompt, idempotencyKey, ...launch } = body as LaunchRequest;
  return {
    version: 1,
    ...(id !== undefined ? {id} : {}),
    instructions: prompt ?? "",
    launch,
    ...(idempotencyKey ? { deduplication_key: idempotencyKey } : {}),
  };
}

// Cover malformed intake as well as accepted requests. Header values never
// belong in the operator inspector or caller-facing task representation.
export function redactHeaders(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactHeaders);
  if (!object(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      k.toLowerCase() === "headers" ? "[redacted]" : redactHeaders(v),
    ]),
  );
}
