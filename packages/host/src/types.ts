/** Shapes shared by the daemon and (by copy) the web client. */

export type SessionStatus = "running" | "exited";

/** Times are epoch milliseconds. `id` is the caller's, so a dismissal can't hit a newer request. */
export type AttentionRequest = { id: string; reason: string; since: number; dismissedAt?: number };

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
  /**
   * The harness conversation the binding last reported for this PTY; keys the durable
   * user-title map. harness: the Bridge adapter id, except Claude Code, which is "claude".
   */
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
  /** Set when an operator session's binding takes follow-ups (POST /sessions/:id/deliveries). */
  delivery?: "bridge-v1";
  /** A managed session's last failed turn, until the next turn starts. Derived, never stored. */
  stall?: { stopReason: string; message: string | null; at: number };
  backend?: "direct" | "tmux";
  recovery?: string;
  /**
   * Launched through a Harness Bridge adapter: its binding socket and launch state. Persisted
   * so a restarted daemon reconnects to the binding of a PTY that kept running.
   */
  bridge?: { adapter: string; socket: string; stateDir: string; generation: number };
  /** A task run in a sandbox (host.json sandboxes). `runDir` holds its sockets; the task can write in it. */
  sandbox?: { profile: string; runDir: string };
  /** Why the session ended before its harness could work, when the sandbox supervisor said so. */
  failure?: string;
  /**
   * An approval or question the harness is holding open for the operator, as its adapter
   * reported it. Attached per response from the session's binding; never persisted.
   */
  attention?: { kind: "approval" | "question"; since: number };
  /**
   * The agent asked for the operator with its own tool call (Relay's request_attention) and has
   * not cleared it. Unlike `attention` it outlives the turn. Dismissing it only stops the flash:
   * it is never an approval. Kept, dismissed, until the caller clears or replaces it.
   */
  attentionRequest?: AttentionRequest;
  /**
   * Read out of the rendered scrollback with the agent's own `display` patterns and
   * attached per response — never persisted, never acted on. Absent when nothing
   * matched, which is the normal case for an agent with no patterns configured. A title
   * reported by the session's Bridge binding takes precedence.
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
   * Cosmetic patterns matched against rendered scrollback. Capture group 1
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
  /** Sandboxes a task launch may ask for by name. Machine-local, because it is all paths. */
  sandboxes?: Record<string, import("./sandbox/profile.js").SandboxProfile>;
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
   * Harness Bridge, opt-in per machine. `tasks` also takes task launches. `adapterRoots` adds
   * absolute directories of adapters beyond the ones shipped in the harness-bridge package.
   * `subscriberToken` is a narrower credential for the /bridge/sessions routes.
   */
  bridge?: { enabled?: boolean; tasks?: boolean; adapterRoots?: string[]; subscriberToken?: string };
};

export type HealthResponse = {
  /** This worker takes bridge-v1 task launches (host.json bridge.tasks). */
  bridgeTasks?: boolean;
  /** The sandbox profiles this worker has. A task that asks for one goes nowhere else. */
  sandboxes?: string[];
  /** Present when the Bridge is enabled on this host. */
  bridge?: { adapters: { id: string; revision: number; executables: string[] }[] };
  taskMcpVersion?:number;
  piDeliveryVersion?: number;
  taskHistory?:boolean;
  hostLabel: string;
  platform: NodeJS.Platform;
  version: string;
  agents: {
    name: string; available: boolean;
    /** The Bridge adapter for this agent's executable and what its probe reported (Bridge hosts only). */
    bridge?: import("./bridge/adapters.js").BridgeProbe;
  }[];
  sessionCount: number;
  /** Which backend this host spawns into. A display fact about the host, so the
   *  client can say it once per host instead of inferring it from each session. */
  sessionBackend: "direct" | "tmux";
};

export type AgentsConfigResponse = AgentsConfig & {
  availability: Record<string, boolean>;
};
