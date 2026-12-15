import fs from "node:fs";
import path from "node:path";
import type { ServerResponse } from "node:http";

import { adapterFile, vibePython } from "../tasks/adapters.js";
import { configureMcp } from "../tasks/harness-mcp.js";
import { DeliveryFixture, sse } from "./fixture.js";
import { runInPrivateTmux, type CheckContext, type CheckOutcome } from "./harness.js";

/** One streamed chat completion. Vibe needs usage in the stream to treat it as complete. */
function respond(res: ServerResponse, n: number): void {
  const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
    [null, { id: `chatcmpl_${n}`, object: "chat.completion.chunk", created: 1, model: "cheap", choices, ...extra }] as [null, unknown];
  sse(res, [
    chunk([{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }]),
    chunk([{ index: 0, delta: {}, finish_reason: "stop" }]),
    chunk([], { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
  ], true);
}

/**
 * vibe-v1: the installed Vibe TUI started through vibe_delivery.py, exactly as a
 * managed launch does, with an isolated VIBE_HOME whose only provider is the fixture.
 */
export async function checkVibe(ctx: CheckContext): Promise<CheckOutcome> {
  const python = vibePython(ctx.executable);
  if (!python) return { passed: false, detail: "no vibe-app-server beside the installed Vibe launcher" };
  let n = 0;
  const fixture = new DeliveryFixture((url, _body, res) => {
    if (!url.endsWith("/chat/completions")) return false;
    respond(res, ++n);
    return true;
  });
  const origin = await fixture.start();
  try {
    const home = path.join(ctx.dir, "vibe-home");
    fs.mkdirSync(home, { mode: 0o700 });
    fs.writeFileSync(path.join(home, "config.toml"), [
      `active_model = "cheap"`,
      `enable_otel = false`,
      `[[providers]]`,
      `name = "fixture"`,
      `api_base = ${JSON.stringify(origin + "/v1")}`,
      `api_key_env_var = "SWITCHBOARD_FIXTURE_KEY"`,
      `api_style = "openai"`,
      `[[models]]`,
      `name = "cheap"`,
      `provider = "fixture"`,
      `alias = "cheap"`,
      "",
    ].join("\n"));
    const binding = { token: fixture.token, delivery: "vibe-v1" as const,
      servers: [{ name: "switchboard", url: origin + "/task-mcp/switchboard" }] };
    const base = { ...ctx.env, VIBE_HOME: home, SWITCHBOARD_FIXTURE_KEY: "fixture", SWITCHBOARD_MCP_TOKEN: fixture.token };
    const { args, env } = configureMcp(path.join(ctx.dir, "binding"), "vibe", binding as never, [], base);
    return await runInPrivateTmux(ctx, fixture, { argv: [python, "-I", adapterFile("vibe_delivery.py"), ...args], env });
  } finally {
    await fixture.stop();
  }
}
