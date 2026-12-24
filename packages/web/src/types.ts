/** Mirrors packages/host/src/types.ts. Kept as a copy rather than a shared package:
 *  the client is a static bundle with no build-time link to any particular host. */

export type SessionStatus = "running" | "exited";

export type Session = {
  id: string;
  idempotencyKey?:string|null;
  managed?: { source:string; taskId:string; kind:"temporary"|"permanent" };
  agent: string;
  cwd: string;
  label: string;
  hasLaunchLabel?: boolean;
  customTitle?: string;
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
  /** The saved conversation this PTY was launched to resume. */
  resume?: { conversationId: string };
  /** The harness conversation last reported in this PTY. */
  conversation?: { harness: string; profile: string; id: string };
  backend?: "direct" | "tmux";
  recovery?: string;
  /** An approval or question the harness is waiting on the operator to answer. */
  attention?: { kind: "approval" | "question"; since: number };
  /** Best-effort, read from scrollback by the host's agents.json patterns. Often absent. */
  model?: string;
  title?: string;
};

/** Why a version-gated follow-up delivery adapter is on or off on a host. */
export type DeliveryStatus = {
  adapter: string;
  version: string | null;
  status: "verified" | "unverified" | "failed";
  verifiedVersions: string[];
  lastCheck?: { passed: boolean; at: number; detail: string };
};

/** What this host's Harness Bridge adapter offers for an agent (present on Bridge hosts). */
export type BridgeProbe = {
  adapter: string;
  revision: number;
  installed: boolean;
  version?: string;
  capabilities: string[];
  reasons?: { capability: string; message: string }[];
};

export type AgentInfo = { name: string; available: boolean; deliveryAdapter?: string; delivery?: DeliveryStatus; bridge?: BridgeProbe };

export type DeliveryCheckRun = {
  id: string; agent: string; adapter: string; version: string | null;
  state: "running" | "passed" | "failed"; detail?: string; startedAt: number; finishedAt?: number;
};

export type Health = {
  taskHistory?:boolean;
  hostLabel: string;
  platform: string;
  version: string;
  agents: AgentInfo[];
  sessionCount: number;
  /** Optional: this bundle may be talking to a daemon older than the field. */
  sessionBackend?: "direct" | "tmux";
};

export type Orphan = {
  id: string;
  pid: number;
  agent: string;
  cwd: string;
  startedAt: number;
  processStartTime: string;
};

export type OrphanKillResult = {
  id: string;
  outcome: "killed" | "already-gone" | "pid-reused" | "unknown-session" | "failed";
  detail?: string;
};

export type AgentPlatformOverride = { cmd?: string; args?: string[] };

export type AgentDef = {
  cmd: string;
  args?: string[];
  /** Display-only. The daemon never runs this. */
  install?: string;
  platform?: Record<string, AgentPlatformOverride>;
  /** Cosmetic scrollback patterns; capture group 1 wins if present. */
  display?: { model?: string; title?: string };
};

export type AgentsConfig = {
  updatedAt: number;
  agents: Record<string, AgentDef>;
};

export type AgentsConfigResponse = AgentsConfig & {
  /** Per-host and never synced: the entry travels, the binary does not. */
  availability: Record<string, boolean>;
};

export type HostEntry = {
  id: string;
  label: string;
  baseUrl: string;
  token: string;
};

export type Claimant = { clientId: string; clientLabel: string; claimedAt: number };
export type ClaimResult = { claimant: Claimant; evicted: Claimant | null };

/** Why a host is not usable right now — the client must tell these apart. */
export type HostStatus = "ok" | "unauthorized" | "offline" | "checking";

/** A conversation the host keeps active (GET /bridge/persistence). */
export type KeepEntry = {
  conversationId: string; harness: string; agent: string; cwd: string; label?: string;
  state: "running" | "restoring" | "waiting" | "failed"; detail?: string; sessionId?: string;
};

export type HostState = {
  entry: HostEntry;
  status: HostStatus;
  health: Health | null;
  sessions: Session[];
  orphans: Orphan[];
  /** Kept-active conversations; null where the host has no keep-active support (no Bridge). */
  keep: KeepEntry[] | null;
  lastSeenAt: number | null;
  error: string | null;
};

/** A session paired with the host it lives on, for the merged cross-host list. */
export type SessionRef = { hostId: string; session: Session };
