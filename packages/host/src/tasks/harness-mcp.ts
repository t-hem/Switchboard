import { randomUUID } from "node:crypto";
import { adapterFile } from "./adapters.js";
import { claudeAttentionHooks, claudeTitleHook, mergeHooks, piTitleExtension } from "../titles.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "smol-toml";
import type { Binding } from "./result-mcp.js";
import type { PromptHarness } from "./prompt.js";

export function configureMcp(
  dir: string,
  harness: PromptHarness,
  binding: Binding,
  args: string[],
  environment: Record<string, string>,
) {
  fs.mkdirSync(dir, { mode: 0o700 });
  const write = (name: string, data: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, data, { mode: 0o600, flag: "wx" });
    return file;
  };
  const env = { ...environment };
  if (binding.delivery) env.SWITCHBOARD_DELIVERY_ORIGIN = new URL(binding.servers.find(s=>s.name==="switchboard")!.url).origin;
  const flags = [...args];
  if (binding.model) {
    for (let i = 0; i < flags.length; i++)
      if (
        ["--model", "-m"].includes(flags[i]!) ||
        (harness === "pi" && binding.model.includes("/") && flags[i] === "--provider")
      ) {
        flags.splice(i, 2);
        i--;
      }
    if (harness === "vibe") env.VIBE_ACTIVE_MODEL = binding.model;
    else flags.push("--model", binding.model);
  }
  write("token", binding.token);
  if (harness === "pi") {
    if(binding.delivery==="pi-v1") env.SWITCHBOARD_PI_DELIVERY="1";
    env.SWITCHBOARD_MCP_BINDING = write("servers.json", JSON.stringify(binding.servers));
    if (binding.tools)
      flags.push(
        "--no-extensions",
        "--no-builtin-tools",
        "--tools",
        [...new Set(["report_result", ...binding.tools])].join(","),
      );
    flags.push("--extension", fileURLToPath(new URL("./pi-extension.js", import.meta.url)));
    if (env.SWITCHBOARD_TITLE_FILE) flags.push("--extension", piTitleExtension());
  } else if (harness === "claude") {
    const title = env.SWITCHBOARD_TITLE_FILE ? [{ hooks:[claudeTitleHook()] }] : [];
    const attention = env.SWITCHBOARD_ATTENTION_FILE ? claudeAttentionHooks() : {};
    if (binding.delivery === "claude-v1") {
      const id = randomUUID();
      env.SWITCHBOARD_CLAUDE_ID = id;
      env.SWITCHBOARD_CLAUDE_DIR = dir;
      const command = { type:"command", command:"/usr/bin/python3",
        args:["-I", adapterFile("claude_delivery.py")] };
      const wake = { hooks:[{ ...command, asyncRewake:true, timeout:604800 }] };
      flags.push("--session-id", id, "--settings", write("delivery.json", JSON.stringify({
        hooks:mergeHooks({
          // StopFailure replaces Stop on an API error: it reports the stall and keeps follow-ups deliverable.
          SessionStart:[wake, ...title], Stop:[wake], StopFailure:[wake], UserPromptSubmit:[{hooks:[command]}],
          PostToolUse:[{matcher:"mcp__switchboard__receive_followup",hooks:[command]}]
        }, attention)
      })), "--allowedTools", "mcp__switchboard__receive_followup");
    } else if (title.length) {
      flags.push("--settings", write("title.json", JSON.stringify({ hooks:mergeHooks({ SessionStart:title }, attention) })));
    }
    const mcpServers = Object.fromEntries(
      binding.servers.map((s) => [
        s.name,
        { type: "http", url: s.url, headers: { Authorization: "Bearer " + binding.token } },
      ]),
    );
    flags.push("--strict-mcp-config", "--mcp-config", write("claude.json", JSON.stringify({ mcpServers })));
  } else if (harness === "codex") {
    for (const s of binding.servers)
      flags.push(
        "-c",
        `mcp_servers.${s.name}={url=${JSON.stringify(s.url)},bearer_token_env_var="SWITCHBOARD_MCP_TOKEN"}`,
      );
  } else {
    const home = environment.VIBE_HOME || path.join(environment.HOME || os.homedir(), ".vibe");
    const original = path.join(home, "config.toml");
    const config = fs.existsSync(original) ? parse(fs.readFileSync(original, "utf8")) : {};
    config.mcp_servers = binding.servers.map((s) => ({
      name: s.name,
      transport: "streamable-http",
      url: s.url,
      auth: { type: "static", api_key_env: "SWITCHBOARD_MCP_TOKEN" },
    }));
    if (binding.model) config.active_model = binding.model;
    write("config.toml", stringify(config));
    if (fs.existsSync(path.join(home, ".env")))
      fs.copyFileSync(path.join(home, ".env"), path.join(dir, ".env"));
    env.VIBE_HOME = dir;
  }
  return { args: flags, env };
}
