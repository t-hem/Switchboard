/** Shapes shared by the daemon and (by copy) the web client. */

export type SessionStatus = "running" | "exited";

export type Session = {
  id: string;
  managed?: { source:string; taskId:string; kind:"temporary"|"permanent" };
  agent: string;
  cwd: string;
  label: string;
  hasLaunchLabel?: boolean;
  customTitle?: string;
  /** The saved conversation this PTY was launched to resume; `conversation` reports what it opened. */
  resume?: { conversationId: string };
  /** The harness conversation last reported in this PTY; keys the durable user-title map. */
  /** harness: the legacy harness name, or for other Bridge adapters the adapter id. */
  conversation?: { harness: string; profile: string; id: string };
  /** Present on session list and detail responses from hosts with title-source support. */
  titles?: { user: string | null; harness: string | null; external: string | null };
  status: SessionStatus;
  exitCode: number | null;
  pid: number;
  cols: number;
  rows: number;
  createdAt: number;
  lastOutputAt: number;
  /** Follow-up delivery adapter of an operator-launched PTY (POST /sessions/:id/deliveries). */
  delivery?: "codex-v1" | "vibe-v1" | "bridge-v1";
  backend?: "direct" | "tmux";
  recovery?: string;
  /**
   * Launched through a Harness Bridge adapter: its binding socket and launch state. Persisted
   * so a restarted daemon reconnects to the binding of a PTY that kept running.
   */
  bridge?: { adapter: string; socket: string; stateDir: string; generation: number };
  /**
   * An approval or question the harness is holding open for the operator, as its adapter
   * reported it. Attached per response from the PTY's attention file; never persisted.
   */
  attention?: { kind: "approval" | "question"; since: number };
  /**
   * Read out of the rendered scrollback with the agent's own `display` patterns and
   * attached per response — never persisted, never acted on. Absent when nothing
   * matched, which is the normal case for an agent with no patterns configured.
   */
  model?: string;
  title?: string;
  /**
   * Generic, caller-supplied creation key. A second POST /sessions with the same key
   * returns this session instead of spawning another one. Persisted with the session
   * metadata so it survives a daemon restart on persistent backends.
   */
  idempotencyKey?: string | null;
};

/** Per-platform override block, keyed by `process.platform`. */
export type AgentPlatformOverride = {
  cmd?: string;
  args?: string[];
};

export type AgentDef = {
  cmd: string;
  args?: string[];
  /** Display-only install hint. The daemon never executes this. */
  install?: string;
  /**
   * The Harness Bridge adapter id for a cmd that wraps a harness under another name (a script
   * that sets up an account and execs `claude`). Portable: it names an adapter, not a path.
   */
  adapter?: string;
  platform?: Record<string, AgentPlatformOverride>;
  /**
   * Cosmetic patterns matched against rendered scrollback (spec §2). Capture group 1
   * wins if present, else the whole match. Keeping these here is what lets a new agent
   * remain a config line; they are about the agent, not the machine, so they sync.
   */
  display?: { model?: string; title?: string };
};

/** An AgentDef with its `platform` block already merged in for this machine. */
export type ResolvedAgent = {
  cmd: string;
  args: string[];
  install?: string;
};

export type AgentsConfig = {
  updatedAt: number;
  agents: Record<string, AgentDef>;
};

export type HostConfig = {
  taskIntakeKey?: string;
  taskLaunch?: import("./tasks/routing.js").TaskLaunch;
  taskGate?: import("./tasks/gate.js").GatePolicy;
  taskApplications?: Record<string, string>;
  port: number;
  token: string;
  hostLabel: string;
  scrollbackBytes: number;
  workspaceRoots: string[];
  /** Directories prepended to PATH when probing and spawning agents. Machine-local. */
  pathPrepend: string[];
  /** Extra environment variables for spawned agents. Machine-local. */
  env: Record<string, string>;
  sessionBackend?: "direct" | "tmux";
  tmux?: { socketPath: string; ownerId: string };
  /**
   * Harness Bridge, opt-in per machine while the integration lands. `adapterRoots` adds
   * absolute directories of adapters beyond the ones shipped in the harness-bridge package.
   */
  bridge?: { enabled?: boolean; tasks?: boolean; adapterRoots?: string[]; subscriberToken?: string };
};

export type HealthResponse = {
  /** This worker takes bridge-v1 task launches (host.json bridge.tasks). */
  bridgeTasks?: boolean;
  /** Present when the Bridge is enabled on this host. */
  bridge?: { adapters: { id: string; revision: number; executables: string[] }[] };
  taskMcpVersion?:number;
  piDeliveryVersion?: number;
  taskHistory?:boolean;
  hostLabel: string;
  platform: NodeJS.Platform;
  version: string;
  agents: {
    name: string; available: boolean; promptHarness?: import("./tasks/prompt.js").PromptHarness;
    /** The Bridge adapter for this agent's executable and what its probe reported (Bridge hosts only). */
    bridge?: import("./bridge/adapters.js").BridgeProbe;
    /** The adapter follow-up delivery uses on this host, when one is enabled. */
    deliveryAdapter?: string;
    /** Why a version-gated adapter is on or off: installed version against verified versions. */
    delivery?: import("./delivery/versions.js").DeliveryStatus;
  }[];
  sessionCount: number;
  /** Which backend this host spawns into. A display fact about the host, so the
   *  client can say it once per host instead of inferring it from each session. */
  sessionBackend: "direct" | "tmux";
};

export type AgentsConfigResponse = AgentsConfig & {
  availability: Record<string, boolean>;
};
