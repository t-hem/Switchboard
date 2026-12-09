import { object } from "./launch-request.js";
import { shortText, tool, validText } from "./workflow.js";

export type Integrations = {
  callback?: { url: string; secret: string };
  context?: { url: string; token: string };
};
function endpoint(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}
export function parseIntegrations(raw: unknown): Integrations {
  if (raw === undefined) return {};
  // Older files can contain ownerWebhook. Ignore it during upgrades.
  if (!object(raw) || Object.keys(raw).some((k) => !["context", "ownerWebhook", "callback"].includes(k)))
    throw Error("Invalid task integrations");
  const result: Integrations = {};
  if (raw.callback !== undefined) {
    if (
      !object(raw.callback) ||
      !endpoint(raw.callback.url) ||
      !validText(raw.callback.secret) ||
      raw.callback.secret.length < 24
    )
      throw Error("Invalid callback endpoint or signing secret");
    result.callback = { url: raw.callback.url, secret: raw.callback.secret };
  }
  if (raw.context !== undefined) {
    if (!object(raw.context) || !endpoint(raw.context.url) || !validText(raw.context.token))
      throw Error("Invalid context integration");
    result.context = { url: raw.context.url, token: raw.context.token };
  }
  return result;
}
export const contextTool = tool(
  "get_task_context",
  "Retrieve additional context for this task from its originating application.",
  { query: shortText },
  ["query"],
);
export async function readContext(
  config: NonNullable<Integrations["context"]>,
  taskId: string,
  attemptId: string,
  args: unknown,
) {
  if (!object(args) || Object.keys(args).length !== 1 || !validText(args.query))
    throw Error("Expected a context query");
  const response = await fetch(config.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json", authorization: "Bearer " + config.token },
    body: JSON.stringify({ taskId, attemptId, query: args.query }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error("Context endpoint unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 65536) {
      await reader.cancel();
      throw Error("Context response too large");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
