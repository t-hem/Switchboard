import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseLaunch } from "./tasks/routing.js";
import { defaultPolicy } from "./tasks/gate.js";
import { parseSandboxes } from "./sandbox/profile.js";
import type { AgentDef, AgentsConfig, HostConfig, ResolvedAgent } from "./types.js";

/** Config lives in ~/.switchboard unless SWITCHBOARD_DIR overrides it (used by tests). */
export function configDir(): string {
  return process.env.SWITCHBOARD_DIR ?? path.join(os.homedir(), ".switchboard");
}

export const HOST_CONFIG_FILE = "host.json";
export const AGENTS_CONFIG_FILE = "agents.json";

const DEFAULT_PORT = 7777;
const DEFAULT_SCROLLBACK_BYTES = 262144;

function defaultWorkspaceRoots(): string[] {
  if (process.platform === "win32") return ["C:\\dev", "C:\\projects"];
  const home = os.homedir();
  return [path.join(home, "dev"), path.join(home, "projects")];
}

function defaultAgents(): AgentsConfig {
  return {
    updatedAt: Date.now(),
    agents: {
      claude: { cmd: "claude", args: [] },
      codex: { cmd: "codex", args: [] },
      pi: { cmd: "pi", args: [], platform: { win32: { cmd: "pi.cmd" } } },
      gemini: { cmd: "gemini", args: [], install: "npm i -g @google/gemini-cli" },
      vibe: { cmd: "vibe", args: [], install: "uv tool install mistral-vibe" },
    },
  };
}

/** Write JSON via a temp file + rename so a crash mid-write can't truncate the config. */
function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Load host.json, creating it with generated defaults on first run.
 * Returns the config plus whether the token was freshly generated, so the
 * caller can print it exactly once.
 */
export function loadHostConfig(): { config: HostConfig; created: boolean } {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, HOST_CONFIG_FILE);

  if (!fs.existsSync(file)) {
    const config: HostConfig = {
      port: DEFAULT_PORT,
      token: randomBytes(24).toString("base64url"),
      hostLabel: os.hostname(),
      scrollbackBytes: DEFAULT_SCROLLBACK_BYTES,
      workspaceRoots: defaultWorkspaceRoots(),
      pathPrepend: [],
      env: {},
    };
    writeJsonAtomic(file, config);
    return { config, created: true };
  }

  const raw = readJson(file);
  if (!isRecord(raw)) throw new Error(`${file} is not a JSON object`);

  const token = typeof raw["token"] === "string" && raw["token"] ? raw["token"] : null;
  if (!token) throw new Error(`${file} has no "token" — delete the file to regenerate it`);

  const taskApplications: Record<string, string> = Object.create(null);
  if (raw.taskApplications !== undefined) {
    if (!isRecord(raw.taskApplications)) throw new Error("taskApplications must map application IDs to tokens");
    const used = new Set([token]);
    for (const [source, secret] of Object.entries(raw.taskApplications)) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(source) || typeof secret !== "string" || secret.length < 24 || used.has(secret)) {
        throw new Error("Each task application needs a valid ID and a unique token of at least 24 characters");
      }
      used.add(secret);
      taskApplications[source] = secret;
    }
  }

  if (raw.taskIntakeKey !== undefined && (typeof raw.taskIntakeKey !== "string" || raw.taskIntakeKey.length < 24 ||
      raw.taskIntakeKey === token || Object.values(taskApplications).includes(raw.taskIntakeKey)))
    throw new Error("taskIntakeKey must be a distinct credential of at least 24 characters");

  const taskGate = { ...defaultPolicy };
  if (raw.taskGate !== undefined) {
    if (!isRecord(raw.taskGate)) throw new Error("taskGate must be an object");
    for (const [name, value] of Object.entries(raw.taskGate)) {
      if (!Object.hasOwn(taskGate, name) || typeof value !== "number" || !Number.isFinite(value)
          || (name === "threshold" ? value <= 0 || value > 1
            : !Number.isSafeInteger(value) || value < (name === "cooldownMs" ? 0 : 1))) {
        throw new Error("Invalid taskGate setting: " + name);
      }
      taskGate[name as keyof typeof taskGate] = value;
    }
  }

  const backend = raw["sessionBackend"] ?? "direct";
  if (backend !== "direct" && backend !== "tmux") throw new Error("sessionBackend must be direct or tmux");
  const tmux = raw["tmux"];
  if (backend === "tmux" && (!isRecord(tmux) || typeof tmux["socketPath"] !== "string" ||
      !path.isAbsolute(tmux["socketPath"]) || typeof tmux["ownerId"] !== "string" ||
      !/^[a-zA-Z0-9_-]{8,64}$/.test(tmux["ownerId"]))) {
    throw new Error("tmux requires an absolute socketPath and an 8–64 character ownerId");
  }

  const bridgeRaw = raw["bridge"];
  if (bridgeRaw !== undefined && (!isRecord(bridgeRaw) || (bridgeRaw["enabled"] !== undefined && typeof bridgeRaw["enabled"] !== "boolean")
      || (bridgeRaw["tasks"] !== undefined && typeof bridgeRaw["tasks"] !== "boolean")
      || (bridgeRaw["subscriberToken"] !== undefined && !(typeof bridgeRaw["subscriberToken"] === "string" && bridgeRaw["subscriberToken"].length >= 32))
      || (bridgeRaw["adapterRoots"] !== undefined && !(Array.isArray(bridgeRaw["adapterRoots"]) && bridgeRaw["adapterRoots"].every((r) => typeof r === "string" && path.isAbsolute(r))))))
    throw new Error("bridge must be { enabled?: boolean, tasks?: boolean, adapterRoots?: absolute paths, subscriberToken?: string of 32+ characters }");
  const bridge = isRecord(bridgeRaw) ? { enabled: bridgeRaw["enabled"] === true, tasks: bridgeRaw["tasks"] === true, ...(typeof bridgeRaw["subscriberToken"] === "string" && { subscriberToken: bridgeRaw["subscriberToken"] }), ...(bridgeRaw["adapterRoots"] ? { adapterRoots: bridgeRaw["adapterRoots"] as string[] } : {}) } : undefined;

  return {
    config: {
      ...(bridge && { bridge }),
      taskIntakeKey: raw.taskIntakeKey as string | undefined,
      sandboxes: parseSandboxes(raw.sandboxes),
      taskApplications, taskGate, taskLaunch: parseLaunch(raw.taskLaunch, taskApplications),
      sessionBackend: backend,
      tmux: backend === "tmux" ? tmux as HostConfig["tmux"] : undefined,
      port: typeof raw["port"] === "number" ? raw["port"] : DEFAULT_PORT,
      token,
      hostLabel: typeof raw["hostLabel"] === "string" ? raw["hostLabel"] : os.hostname(),
      scrollbackBytes:
        typeof raw["scrollbackBytes"] === "number" ? raw["scrollbackBytes"] : DEFAULT_SCROLLBACK_BYTES,
      workspaceRoots: Array.isArray(raw["workspaceRoots"])
        ? raw["workspaceRoots"].filter((r): r is string => typeof r === "string")
        : defaultWorkspaceRoots(),
      pathPrepend: Array.isArray(raw["pathPrepend"])
        ? raw["pathPrepend"].filter((r): r is string => typeof r === "string")
        : [],
      env: isRecord(raw["env"])
        ? Object.fromEntries(
            Object.entries(raw["env"]).filter((e): e is [string, string] => typeof e[1] === "string"),
          )
        : {},
    },
    created: false,
  };
}

/** Load agents.json, creating it with defaults on first run. */
export function loadAgentsConfig(): AgentsConfig {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, AGENTS_CONFIG_FILE);

  if (!fs.existsSync(file)) {
    const config = defaultAgents();
    writeJsonAtomic(file, config);
    return config;
  }

  const raw = readJson(file);
  if (!isRecord(raw)) throw new Error(`${file} is not a JSON object`);
  const agents = isRecord(raw["agents"]) ? (raw["agents"] as Record<string, AgentDef>) : {};
  return {
    updatedAt: typeof raw["updatedAt"] === "number" ? raw["updatedAt"] : 0,
    agents,
  };
}

/** Persist agents.json verbatim. `updatedAt` is stamped by the caller. */
export function writeAgentsConfig(config: AgentsConfig): void {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(path.join(dir, AGENTS_CONFIG_FILE), config);
}

/** Merge an agent's `platform[process.platform]` block over its base definition. */
export function resolveAgent(def: AgentDef, platform: NodeJS.Platform = process.platform): ResolvedAgent {
  const override = def.platform?.[platform];
  const resolved: ResolvedAgent = {
    cmd: override?.cmd ?? def.cmd,
    args: override?.args ?? def.args ?? [],
  };
  if (def.install !== undefined) resolved.install = def.install;
  return resolved;
}
