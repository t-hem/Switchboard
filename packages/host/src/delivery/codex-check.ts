import fs from "node:fs";
import path from "node:path";

import { adapterFile } from "../tasks/adapters.js";
import { configureMcp } from "../tasks/harness-mcp.js";
import { DeliveryFixture, sse } from "./fixture.js";
import { runInPrivateTmux, type CheckContext, type CheckOutcome } from "./harness.js";

/** A Responses API stream of one short assistant message. */
function respond(res: import("node:http").ServerResponse, n: number): void {
  const id = `resp_${n}`, msg = `msg_${n}`;
  const item = { type: "message", role: "assistant", id: msg, status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
  sse(res, [
    ["response.created", { type: "response.created", response: { id } }],
    ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } }],
    ["response.output_text.delta", { type: "response.output_text.delta", item_id: msg, output_index: 0, content_index: 0, delta: "ok" }],
    ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
    ["response.completed", { type: "response.completed", response: { id, usage: {
      input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }],
  ]);
}

/**
 * codex-v1: the installed Codex TUI behind codex-delivery.mjs, in an isolated
 * CODEX_HOME whose only provider is the fixture's Responses endpoint.
 */
export async function checkCodex(ctx: CheckContext): Promise<CheckOutcome> {
  let n = 0;
  const fixture = new DeliveryFixture((url, _body, res) => {
    if (!url.endsWith("/responses")) return false;
    respond(res, ++n);
    return true;
  });
  const origin = await fixture.start();
  try {
    const home = path.join(ctx.dir, "codex-home");
    fs.mkdirSync(home, { mode: 0o700 });
    fs.writeFileSync(path.join(home, "config.toml"), [
      `model = "cheap"`,
      `model_provider = "fixture"`,
      `check_for_update_on_startup = false`,
      `[model_providers.fixture]`,
      `name = "fixture"`,
      `base_url = ${JSON.stringify(origin + "/v1")}`,
      `wire_api = "responses"`,
      `env_key = "SWITCHBOARD_FIXTURE_KEY"`,
      `[projects.${JSON.stringify(ctx.dir)}]`,
      `trust_level = "trusted"`,
      "",
    ].join("\n"));
    const binding = { token: fixture.token, delivery: "codex-v1" as const,
      servers: [{ name: "switchboard", url: origin + "/task-mcp/switchboard" }] };
    const base = { ...ctx.env, CODEX_HOME: home, SWITCHBOARD_FIXTURE_KEY: "fixture", SWITCHBOARD_MCP_TOKEN: fixture.token };
    // The same flags and environment a managed launch gets, then the same relay.
    const { args, env } = configureMcp(path.join(ctx.dir, "binding"), "codex", binding as never, [], base);
    return await runInPrivateTmux(ctx, fixture, {
      argv: [process.execPath, adapterFile("codex-delivery.mjs"), ctx.executable, ...args],
      env,
    });
  } finally {
    await fixture.stop();
  }
}
