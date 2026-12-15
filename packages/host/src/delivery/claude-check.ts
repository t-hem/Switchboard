import fs from "node:fs";
import path from "node:path";
import type { ServerResponse } from "node:http";

import { configureMcp } from "../tasks/harness-mcp.js";
import { DeliveryFixture, sendJson, sse } from "./fixture.js";
import { runInPrivateTmux, type CheckContext, type CheckOutcome } from "./harness.js";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

/** An Anthropic Messages reply, streamed or not as the request asked. */
function reply(res: ServerResponse, n: number, block: Block, stream: boolean): void {
  const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
  const message = { id: `msg_${n}`, type: "message", role: "assistant", model: "cheap", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  if (!stream) return sendJson(res, { ...message, content: [block], stop_reason: stop });
  const start = block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} };
  const delta = block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) };
  sse(res, [
    ["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: start }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }],
    ["message_stop", { type: "message_stop" }],
  ]);
}

/**
 * claude-v1: the installed Claude Code with the managed wake and PostToolUse hooks, in
 * an isolated CLAUDE_CONFIG_DIR whose API is the fixture. The fixture model answers the
 * wake message by calling receive_followup, as a cooperative model would.
 */
export async function checkClaude(ctx: CheckContext): Promise<CheckOutcome> {
  let n = 0;
  const fixture = new DeliveryFixture((url, body, res) => {
    if (!url.startsWith("/v1/messages")) return false;
    if (url.startsWith("/v1/messages/count_tokens")) { sendJson(res, { input_tokens: 1 }); return true; }
    const request = JSON.parse(body) as { stream?: boolean };
    const wake = /receive_followup with id ([0-9a-f-]{36})/.exec(body);
    const answered = body.includes('"tool_result"');
    const block: Block = wake && !answered
      ? { type: "tool_use", id: `toolu_${n + 1}`, name: "mcp__switchboard__receive_followup", input: { id: wake[1]! } }
      : { type: "text", text: "ok" };
    reply(res, ++n, block, request.stream === true);
    return true;
  });
  const origin = await fixture.start();
  try {
    const config = path.join(ctx.dir, "claude-config");
    fs.mkdirSync(config, { mode: 0o700 });
    const key = "sk-ant-fixture-" + fixture.token.slice(-20);
    // Skip onboarding, the API key prompt and the workspace trust dialog; hooks need trust.
    fs.writeFileSync(path.join(config, ".claude.json"), JSON.stringify({
      hasCompletedOnboarding: true,
      customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
      projects: { [ctx.dir]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
    }));
    const binding = { token: fixture.token, delivery: "claude-v1" as const,
      servers: [{ name: "switchboard", url: origin + "/task-mcp/switchboard" }] };
    const base = { ...ctx.env, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: origin, ANTHROPIC_API_KEY: key,
      DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
      SWITCHBOARD_MCP_TOKEN: fixture.token };
    const { args, env } = configureMcp(path.join(ctx.dir, "binding"), "claude", binding as never, ["--model", "cheap"], base);
    return await runInPrivateTmux(ctx, fixture, { argv: [ctx.executable, ...args], env });
  } finally {
    await fixture.stop();
  }
}
