import fs from "node:fs";
import path from "node:path";

import { promptHarness } from "./tasks/prompt.js";
import { nanoid } from "nanoid";
import type { SessionBackend, SessionHandle } from "./backends/types.js";

import type { SessionLedger } from "./ledger.js";
import type { AgentRegistry } from "./registry.js";
import { createSessionBackend } from "./platform/index.js";
import { configDir } from "./config.js";
import { SCAN_BYTES, extractDisplay } from "./display.js";
import type { DisplayFields } from "./display.js";
import { RingBuffer } from "./ringbuffer.js";
import { SessionDeliveryError, type SessionReceipt } from "./session-delivery.js";
import { SavedSessions, type SavedSession } from "./saved-sessions.js";
import { ConversationTitles, conversationKey, observerDir, titleHarness } from "./titles.js";
import type { AttentionRequest, HostConfig, Session } from "./types.js";
import { bundledAdapterRoot, type BridgeAdapters } from "./bridge/adapters.js";
import { MCP_PORT, SANDBOX_ADAPTERS, SANDBOX_TASKS, checkSandbox, makeRunDir, openOwnSocket, sandboxCwd, sandboxSpec, supervisorArgv, type SandboxProfile } from "./sandbox/profile.js";
import { BridgeOwner, type BridgeState } from "./bridge/owner.js";
import { cleanup as bridgeCleanup, prepare as bridgePrepare, type InstalledAdapter } from "harness-bridge/host";
import { BridgeRequestError } from "harness-bridge";

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const KILL_GRACE_MS = 3000;
const KILL_ESCALATION_MS = 2000;

export type Subscriber = {
  onData: (chunk: Buffer) => void;
  onExit: (exitCode: number | null) => void;
};

export type CreateOptions = {
  managed?:Session["managed"];
  agent: string;
  cwd: string;
  cols?: number;
  rows?: number;
  extraArgs?: string[];
  initialPrompt?: string;
  taskMcp?: import("./tasks/result-mcp.js").Binding;
  /** Run the task in this sandbox profile (host.json sandboxes), or refuse it. */
  sandbox?: string;
  label?: string;
  idempotencyKey?: string;
  /** Open this saved harness conversation instead of a new one (an operator session only). */
  resume?: { conversationId: string };
};

const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
/** Each harness's own interactive command for opening a saved conversation by its full ID. */
export function resumeArgs(harness: ReturnType<typeof titleHarness>, conversationId: string): string[] {
  if (!CONVERSATION_ID.test(conversationId))
    throw new SessionError("conversationId must be the harness's full conversation ID", 400);
  switch (harness) {
    case "claude": return ["--resume", conversationId]; // never --fork-session
    case "codex": return ["resume", conversationId];
    case "vibe": return ["--resume", conversationId];
    case "pi": return ["--session", conversationId]; // bare --resume opens a picker
    default: throw new SessionError("This agent cannot resume a conversation", 400);
  }
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,200}$/;
/** Validated so an arbitrary caller string never becomes unbounded persisted metadata. */
export function validateIdempotencyKey(key: string): string {
  if (!IDEMPOTENCY_KEY.test(key)) throw new SessionError("idempotencyKey must be 1-200 characters of [A-Za-z0-9._:-]", 400);
  return key;
}

/** Thrown for conditions that map onto a specific HTTP status. */
export class SessionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "SessionError";
  }
}

type SessionRuntime = {
  session: Session;
  pty: SessionHandle;
  scrollback: RingBuffer;
  subscribers: Set<Subscriber>;
  /** Resolved when the pty actually exits, so termination can be awaited. */
  exitWaiters: Set<() => void>;
  /** Someone asked for this session to end, so its exit is expected whatever the code. */
  stopRequested?: boolean;
  /** Last scrollback scan, reused until new output or a new terminal title makes it stale. */
  display: { at: number; title: string | undefined; fields: DisplayFields } | null;
  /** The owner connection to this PTY's Bridge binding, for sessions launched through the Bridge. */
  owner?: BridgeOwner;
  /** A turn ran before the binding named its conversation. */
  unsavedTurn?: boolean;
};

/**
 * Conversation keys predate the Bridge and use the old harness names, so titles saved for a
 * conversation survive the move. Adapters not listed here key by their own id.
 */
const SANDBOX_FAILURE = "sandbox-failure";
/** The node_modules folder the Bridge adapters load from: an adapter's relay runs inside the sandbox. */
const bridgeModules = (): string => path.resolve(bundledAdapterRoot(), "..", "..");
const LEGACY_CONVERSATION_KEYS: Record<string, string> = { "claude-code": "claude" };
const conversationHarness = (adapterId: string): string => LEGACY_CONVERSATION_KEYS[adapterId] ?? adapterId;

/** Short enough for sun_path whatever the session id: XDG_RUNTIME_DIR or /tmp, then 0700. */
function bridgeSocketDir(): string {
  const base = process.env.XDG_RUNTIME_DIR && Buffer.byteLength(process.env.XDG_RUNTIME_DIR) < 60 ? process.env.XDG_RUNTIME_DIR : "/tmp";
  const dir = path.join(base, `switchboard-bridge-${process.getuid?.() ?? "user"}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0)
    throw new SessionError(`${dir} is not a private directory`, 500);
  return dir;
}

function validateCwd(cwd: string): string {
  if (!cwd || typeof cwd !== "string") throw new SessionError("cwd is required", 400);
  // path.resolve keeps drive-letter paths intact on Windows and does not impose
  // POSIX separators anywhere.
  const resolved = path.resolve(cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new SessionError(`cwd does not exist: ${resolved}`, 400);
  }
  if (!stat.isDirectory()) throw new SessionError(`cwd is not a directory: ${resolved}`, 400);
  return resolved;
}

function clampDimension(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1000, Math.max(1, Math.floor(value)));
}

/**
 * The Bridge tool policy for a task's tool list. A tool list names tools of the task's MCP
 * servers, and Switchboard's MCP proxy filters each server by it (result-mcp.ts). Pi tasks also
 * lose every native tool, as they did before the Bridge: the allow list holds only the listed
 * tools on each task server, so nothing else runs. Other harnesses keep their native tools.
 */
export function toolPolicyFor(adapterId: string, binding: { tools?: string[]; servers: { name: string }[] }): { allow: string[] } | undefined {
  if (adapterId !== "pi" || !binding.tools) return undefined;
  return { allow: binding.servers.flatMap((s) => binding.tools!.map((t) => `${s.name}.${t}`)) };
}

/**
 * The user title a PTY shows after its binding reports a conversation. A changed conversation
 * shows its saved title, or none. The first report instead adopts the PTY's current title for
 * that conversation (adopt: save it), unless the conversation already has one saved or the
 * report is clear/new/fork, which always begin a different conversation than the one named.
 */
export function conversationTitle(o: { first: boolean; current: string | undefined; saved: string | undefined; source: string }): { title: string | undefined; adopt?: string } {
  const fresh = ["clear", "new", "fork"].includes(o.source);
  if (o.first && o.current && o.saved === undefined && !fresh) return { title: o.current, adopt: o.current };
  return { title: o.saved };
}

export class SessionManager {
  readonly #sessions = new Map<string, SessionRuntime>();
  #shuttingDown = false;
  readonly #dir = configDir();
  readonly #titles = new ConversationTitles(path.join(this.#dir, "conversation-titles.json"));
  readonly #saved = new SavedSessions(path.join(this.#dir, "saved-sessions.json"), (c) => this.#titles.get(c));
  #bridge: BridgeAdapters | null = null;
  /** Bridge launches still preparing, by idempotency key, so a repeat waits for the first. */
  readonly #preparing = new Map<string, Promise<Session>>();

  constructor(
    private readonly hostConfig: HostConfig,
    private readonly registry: AgentRegistry,
    private readonly ledger: SessionLedger,
    private readonly backend: SessionBackend = createSessionBackend(hostConfig, configDir()),
    private readonly recordExit?: (session:Session)=>void,
  ) {
    for (const { session, handle } of backend.recover?.() ?? []) this.#register(session, handle);
  }

  /**
   * Launch operator sessions through Harness Bridge adapters where one claims the agent's
   * executable and can launch it. Reconnects to the bindings of recovered Bridge sessions.
   */
  useBridge(bridge: BridgeAdapters): void {
    this.#bridge = bridge;
    for (const runtime of this.#sessions.values()) this.#connectBridge(runtime);
  }

  /**
   * Remove report files the pre-Bridge title and attention hooks left behind. Nothing
   * writes them any more, save a PTY launched before the upgrade that is still running.
   * Called once by the daemon at startup.
   */
  sweepTitleObservers(): void {
    try {
      const dir = observerDir(this.#dir);
      for (const name of fs.readdirSync(dir)) {
        const live = this.#sessions.get(name.split(".")[0]!);
        if (!live || live.session.status !== "running") fs.rmSync(path.join(dir, name), { force: true });
      }
    } catch { /* no observer directory */ }
  }

  list(): Session[] {
    for (const { session, handle } of this.backend.recover?.() ?? []) {
      if (!this.#sessions.has(session.id)) this.#register(session, handle);
    }
    return [...this.#sessions.values()].map((r) => this.#decorate(r));
  }

  get(id: string): Session | null {
    const runtime = this.#sessions.get(id);
    return runtime ? this.#decorate(runtime) : null;
  }

  /**
   * Apply the conversation a binding reported for this PTY.
   *
   * A changed conversation ID (resume, clear, new) replaces the displayed user title with
   * the one saved for the new conversation, or drops it so the launch and harness
   * titles show through. The first observation instead adopts an existing PTY title for
   * that conversation, so naming a terminal before its binding reports is not lost, unless
   * it reports clear/new/fork: then the named conversation is not the one reported.
   */
  #applyConversation(runtime: SessionRuntime, next: NonNullable<Session["conversation"]>, source: string): void {
    const { session } = runtime;
    const previous = session.conversation;
    // One opened by a resume or fork already has turns in it.
    const used = source === "resume" || source === "fork" || session.resume?.conversationId === next.id || runtime.unsavedTurn === true;
    if (previous && conversationKey(previous) === conversationKey(next)) {
      if (used && !this.#saved.has(next)) this.#saveSession(runtime);
      return;
    }
    try {
      const decided = conversationTitle({ first: !previous, current: session.customTitle, saved: this.#titles.get(next), source });
      if (decided.adopt) this.#titles.set(next, decided.adopt);
      if (decided.title === undefined) delete session.customTitle;
      else session.customTitle = decided.title;
      session.conversation = next;
      this.backend.save?.(session);
      console.log(`[session ${session.id}] conversation ${source || "changed"}: ${next.id}${session.customTitle ? ` (title "${session.customTitle}")` : ""}`);
    } catch (err) {
      console.log(`[session ${session.id}] conversation title update failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (used) this.#saveSession(runtime);
  }

  /** Record the conversation this PTY shows as one that can be reopened. Never a task's. */
  #saveSession(runtime: SessionRuntime): void {
    const { session } = runtime;
    if (session.managed) return;
    if (!session.conversation) { runtime.unsavedTurn = true; return; }
    runtime.unsavedTurn = false;
    try {
      this.#saved.save(session.conversation, {
        agent: session.agent, cwd: session.cwd, title: runtime.owner?.state.title ?? null,
        ...(session.hasLaunchLabel && { label: session.label }),
      });
    } catch (err) {
      console.log(`[session ${session.id}] not saved for reopening: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Conversations that can be reopened here: those no running session shows. */
  savedSessions(): (SavedSession & { name: string | null })[] {
    const shown = new Set([...this.#sessions.values()].filter((r) => r.session.status === "running" && r.session.conversation)
      .map((r) => `${r.session.conversation!.harness} ${r.session.conversation!.id}`));
    return this.#saved.list().filter((s) => !shown.has(`${s.harness} ${s.conversationId}`));
  }

  setCustomTitle(id: string, title: string | null): void {
    const runtime = this.#sessions.get(id);
    if (!runtime) throw new SessionError("Unknown session", 404);
    const { session } = runtime;
    const previous = session.customTitle;
    if (title) session.customTitle = title;
    else delete session.customTitle;
    try {
      this.backend.save?.(session);
    } catch (err) {
      if (previous === undefined) delete session.customTitle;
      else session.customTitle = previous;
      throw err;
    }
    if (session.conversation) {
      try { this.#titles.set(session.conversation, title); }
      catch (err) { console.log(`[session ${id}] conversation title not saved: ${err instanceof Error ? err.message : String(err)}`); }
    }
  }

  /** Set or clear what the agent asks of the operator. Repeating a request keeps its dismissal. */
  setAttentionRequest(id: string, request: Omit<AttentionRequest, "dismissedAt"> | null): void {
    const { session } = this.#require(id);
    if (!request && !session.attentionRequest) return;
    if (request && session.status !== "running") throw new SessionError("The session has exited", 409);
    if (request && request.id === session.attentionRequest?.id) return;
    this.#storeAttentionRequest(session, request ?? undefined);
    console.log(`[session ${id}] attention ${request ? `requested (${request.id})` : "request cleared"}`);
  }

  /** The operator saw the request. It names the one they saw: a newer request keeps flashing. */
  dismissAttentionRequest(id: string, requestId: string): void {
    const { session } = this.#require(id);
    const current = session.attentionRequest;
    if (current?.id !== requestId) throw new SessionError("That request is no longer open", 409);
    if (current.dismissedAt !== undefined) return;
    this.#storeAttentionRequest(session, { ...current, dismissedAt: Date.now() });
    console.log(`[session ${id}] attention request dismissed (${requestId})`);
  }

  #storeAttentionRequest(session: Session, next: AttentionRequest | undefined): void {
    const previous = session.attentionRequest;
    if (next) session.attentionRequest = next;
    else delete session.attentionRequest;
    try {
      this.backend.save?.(session);
    } catch (err) {
      if (previous) session.attentionRequest = previous;
      else delete session.attentionRequest;
      throw err;
    }
  }

  /**
   * Attach the agent's cosmetic display fields to a copy of the session.
   *
   * A copy because `session` is persisted metadata on the tmux backend, and these
   * fields are derived per response rather than stored. Rescanned only when there has
   * been new output since the last scan, so an idle fleet costs one cache read per poll.
   * Failure is silence by design: a row renders with whatever it already had.
   */
  #decorate(runtime: SessionRuntime): Session {
    const session = runtime.session;
    let fields: DisplayFields = {};
    try {
      const patterns = this.registry.config.agents[session.agent]?.display;
      const terminalTitle = this.backend.displayTitle?.(runtime.session.id);
      let cached = runtime.display;
      if (cached === null || cached.at !== runtime.session.lastOutputAt || cached.title !== terminalTitle) {
        const text = runtime.scrollback.tail(SCAN_BYTES).toString("utf8");
        cached = {
          at: runtime.session.lastOutputAt,
          title: terminalTitle,
          fields: extractDisplay(text, patterns, terminalTitle),
        };
        runtime.display = cached;
      }
      fields = cached.fields;
    } catch { /* A missing display sample leaves the launch and user titles available. */ }
    const generated = session.managed ? `${session.managed.source} · ${session.managed.taskId}` : `${path.basename(session.cwd)} · ${session.agent}`;
    const explicit = session.hasLaunchLabel ?? (session.label !== generated);
    let attention: Session["attention"];
    let delivery: Session["delivery"];
    let stall: Session["stall"];
    if (session.status === "running" && runtime.owner) {
      attention = runtime.owner.state.attention ?? undefined;
      if (runtime.owner.client?.has("deliver") && !session.managed) delivery = "bridge-v1";
      if (runtime.owner.state.title) fields = { ...fields, title: runtime.owner.state.title };
      if (session.managed && runtime.owner.state.stall) stall = runtime.owner.state.stall;
    }
    // delivery is set only here: a record from before the Bridge may still carry a legacy value.
    return { ...session, ...fields, ...(attention && { attention }), ...(stall && { stall }), delivery, titles: {
      user: session.customTitle ?? null, harness: fields.title ?? null, external: explicit ? session.label : null,
    } };
  }

  /**
   * Atomic creation lookup: refresh durable intents first, then search live sessions.
   * Synchronous on purpose — check-then-create has no await between it, so a duplicate
   * request in the same daemon cannot interleave a second spawn.
   */
  findByIdempotencyKey(key: string): Session | null {
    const wanted = validateIdempotencyKey(key);
    for (const { session, handle } of this.backend.recover?.() ?? []) {
      if (!this.#sessions.has(session.id)) this.#register(session, handle);
    }
    for (const runtime of this.#sessions.values()) {
      if (runtime.session.idempotencyKey === wanted) return runtime.session;
    }
    return null;
  }

  /** A running PTY of `agent` already showing this conversation, if any. */
  liveConversation(agent: string, conversationId: string): Session | null {
    const executable = this.registry.executablePath(agent);
    const harness = executable ? titleHarness(executable) : undefined;
    if (!harness && !this.#bridge) return null;
    for (const { session, handle } of this.backend.recover?.() ?? []) {
      if (!this.#sessions.has(session.id)) this.#register(session, handle);
    }
    for (const runtime of this.#sessions.values()) {
      const s = runtime.session;
      const shown = s.bridge ? conversationHarness(s.bridge.adapter) : harness;
      if (s.status === "running" && s.agent === agent && s.conversation && s.conversation.harness === shown && s.conversation.id === conversationId) return s;
    }
    return null;
  }

  get count(): number {
    return this.#sessions.size;
  }

  supportsSnapshots(id: string): boolean { return !!this.#require(id).pty.snapshot; }

  snapshot(id: string) { return this.#require(id).pty.snapshot?.(); }

  /**
   * Create a session, through a Harness Bridge adapter when this host enables the Bridge, an
   * adapter claims the agent's executable and its probe offers launch (and resume, to resume).
   * Otherwise it is a plain PTY from create(). A task launch has no such fallback: it is refused.
   */
  async createSession(opts: CreateOptions): Promise<Session> {
    const route = await this.#bridgeRoute(opts);
    if (!route) return this.create(opts);
    const key = opts.idempotencyKey ? validateIdempotencyKey(opts.idempotencyKey) : null;
    // Synchronous from here to the reservation, like create(): no await between check and set.
    if (key) {
      const existing = this.findByIdempotencyKey(key) ;
      if (existing) return existing;
      const preparing = this.#preparing.get(key);
      if (preparing) return preparing;
    }
    if (opts.resume) {
      const live = this.liveConversation(opts.agent, opts.resume.conversationId);
      if (live) return live;
    }
    const created = this.#createBridge(opts, route.adapter, route.executable, key);
    if (key) {
      this.#preparing.set(key, created);
      void created.finally(() => this.#preparing.delete(key)).catch(() => {});
    }
    return created;
  }

  async #bridgeRoute(opts: CreateOptions): Promise<{ adapter: InstalledAdapter; executable: string } | null> {
    const bridge = this.#bridge;
    if (opts.initialPrompt !== undefined) throw new SessionError("Send the first prompt as a delivery (POST /sessions/:id/deliveries)", 400);
    const task = !!opts.taskMcp;
    if (task && opts.taskMcp!.delivery !== "bridge-v1") throw new SessionError("Task launches use delivery bridge-v1", 400);
    if (opts.managed && !task) throw new SessionError("A managed session needs a task binding", 400);
    if (!bridge) {
      if (task) throw new SessionError("Task launches need a Harness Bridge host (host.json bridge.enabled)", 400);
      return null;
    }
    if (task && this.hostConfig.bridge?.tasks !== true) throw new SessionError("This host does not take task launches (host.json bridge.tasks)", 400);
    const executable = this.registry.executablePath(opts.agent);
    const adapterId = this.registry.config.agents[opts.agent]?.adapter;
    const adapter = executable ? bridge.forExecutable(executable, adapterId) : null;
    if (!executable || !adapter) {
      if (task) throw new SessionError("No Bridge adapter for this agent", 400);
      return null;
    }
    const probed = await bridge.probe(executable, adapterId, true);
    const needs = opts.resume ? ["launch", "resume"] : task ? ["launch", "deliver", "mcp", ...(toolPolicyFor(adapter.manifest.id, opts.taskMcp!) ? ["toolPolicy"] : [])] : ["launch"];
    if (task && !(probed?.installed && needs.every((c) => probed.capabilities.includes(c))))
      throw new SessionError(`${adapter.manifest.id} cannot take Bridge task launches here`, 400);
    if (!probed?.installed || !needs.every((c) => probed.capabilities.includes(c))) {
      console.log(`[bridge] launching ${opts.agent} as a plain terminal, without its saved name or messages: ${probed?.reasons?.map((r) => r.message).join("; ") || `${adapter.manifest.id} does not offer ${needs.join(" and ")} here`}`);
      return null;
    }
    return { adapter, executable };
  }

  async #createBridge(opts: CreateOptions, adapter: InstalledAdapter, executable: string, idempotencyKey: string | null): Promise<Session> {
    if (this.#shuttingDown) throw new SessionError("Host is shutting down", 503);
    const resolvedAgent = this.registry.resolved(opts.agent);
    if (!resolvedAgent) throw new SessionError(`unknown agent: ${opts.agent}`, 400);
    let cwd = validateCwd(opts.cwd);
    if (opts.resume && !CONVERSATION_ID.test(opts.resume.conversationId))
      throw new SessionError("conversationId must be the harness's full conversation ID", 400);
    const profile = opts.sandbox === undefined ? null : await this.#sandboxProfile(opts, adapter);
    const id = nanoid();
    const runDir = path.join(bridgeSocketDir(), `${id}.d`);
    const socket = profile ? path.join(runDir, "bind", "b.sock") : path.join(bridgeSocketDir(), `${id}.sock`);
    const stateDir = path.join(this.#dir, "bridge", id);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const generation = 1;
    const task = opts.taskMcp?.delivery === "bridge-v1" ? opts.taskMcp : undefined;
    const policy = task && toolPolicyFor(adapter.manifest.id, task);
    if (profile) {
      try { cwd = sandboxCwd(profile, cwd); }
      catch (err) { fs.rmSync(stateDir, { recursive: true, force: true }); throw new SessionError(`No sandbox: ${err instanceof Error ? err.message : String(err)}`, 400); }
    }
    const request = {
      session: { id, generation }, executable, cwd, mode: task ? "managed" as const : "interactive" as const,
      extraArgs: [...resolvedAgent.args, ...(opts.extraArgs ?? [])], binding: { socket }, stateDir,
      ...(opts.resume && { conversationId: opts.resume.conversationId }),
      ...(task?.model && { model: task.model }),
      // The header is "Bearer <token>" from SWITCHBOARD_MCP_AUTHORIZATION, which the tmux start script
      // derives from the gate's token file (see mcpToken below): never in argv or an adapter-written file.
      ...(task && { mcpServers: task.servers.map((s) => ({ name: s.name, transport: "http" as const, url: profile ? `http://127.0.0.1:${MCP_PORT}/task-mcp/${s.name}` : s.url, headers: { Authorization: { env: "SWITCHBOARD_MCP_AUTHORIZATION" } } })) }),
      ...(policy && { toolPolicy: policy, required: ["toolPolicy"] }),
    };
    const env = { ...(this.registry.env as Record<string, string>) };
    let plan;
    try {
      plan = await bridgePrepare(adapter, request, { env });
    } catch (err) {
      fs.rmSync(stateDir, { recursive: true, force: true });
      if (err instanceof BridgeRequestError && (err.code === "invalid_input" || err.code === "unsupported" || err.code === "unverified"))
        throw new SessionError(`${adapter.manifest.id}: ${err.message}`, 400);
      throw new SessionError(`${adapter.manifest.id} could not prepare the launch: ${err instanceof Error ? err.message : String(err)}`, 502);
    }
    if (this.#shuttingDown) { fs.rmSync(stateDir, { recursive: true, force: true }); throw new SessionError("Host is shutting down", 503); }
    Object.assign(env, plan.env ?? {});
    for (const name of plan.unsetEnv ?? []) delete env[name];
    let argv: string[] = plan.argv;
    if (profile) {
      const spec = sandboxSpec(profile, { runDir, cwd, argv, planEnv: (plan.env ?? {}) as Record<string, string>, origin: new URL(task!.servers[0]!.url).origin,
        names: task!.servers.map((s) => s.name), failure: path.join(stateDir, SANDBOX_FAILURE), modules: bridgeModules() });
      const file = path.join(stateDir, "sandbox.json");
      makeRunDir(runDir);
      fs.writeFileSync(file, JSON.stringify(spec), { mode: 0o600 });
      argv = supervisorArgv(file);
    }
    const session: Session = {
      id,
      ...(profile && { sandbox: { profile: opts.sandbox!, runDir } }),
      ...(opts.managed && { managed: opts.managed }),
      agent: opts.agent,
      cwd,
      hasLaunchLabel: Boolean(opts.label?.trim()),
      label: opts.label?.trim() || (opts.managed ? `${opts.managed.source} · ${opts.managed.taskId}` : `${path.basename(cwd)} · ${opts.agent}`),
      status: "running",
      exitCode: null,
      pid: 0,
      cols: clampDimension(opts.cols, DEFAULT_COLS),
      rows: clampDimension(opts.rows, DEFAULT_ROWS),
      createdAt: Date.now(),
      lastOutputAt: Date.now(),
      idempotencyKey,
      ...(opts.resume && { resume: { conversationId: opts.resume.conversationId } }),
      bridge: { adapter: adapter.manifest.id, socket, stateDir, generation },
    };
    this.#bridgeCleanups.set(id, { adapter, cleanup: plan.cleanup ?? {} });
    // On disk too, so a daemon restarted while the PTY lives still runs the adapter's cleanup.
    if (plan.cleanup && Object.keys(plan.cleanup).length > 0) fs.writeFileSync(cleanupFile(stateDir), JSON.stringify(plan.cleanup), { mode: 0o600 });
    let child: SessionHandle;
    try {
      child = this.backend.create({ session, executable: argv[0]!, args: argv.slice(1), env, ...(task && { mcpToken: task.token }),
        ...(profile && { limits: { memoryGB: profile.memoryGB, tasks: SANDBOX_TASKS } }) });
    } catch (err) {
      this.#bridgeCleanups.delete(id);
      fs.rmSync(stateDir, { recursive: true, force: true });
      if (profile) fs.rmSync(runDir, { recursive: true, force: true });
      fs.rmSync(cleanupFile(stateDir), { force: true });
      for (const recovered of this.backend.recover?.() ?? []) {
        if (!this.#sessions.has(recovered.session.id)) this.#register(recovered.session, recovered.handle);
      }
      throw err;
    }
    session.pid = child.pid;
    this.#register(session, child);
    console.log(`[session ${id}] spawned ${opts.agent} through bridge adapter ${adapter.manifest.id} (pid ${child.pid}) in ${cwd}`);
    return session;
  }

  /** The profile a task asked for, checked against this machine. Every doubt refuses the launch. */
  async #sandboxProfile(opts: CreateOptions, adapter: InstalledAdapter): Promise<SandboxProfile> {
    const profile = this.hostConfig.sandboxes?.[opts.sandbox!];
    const refuse = (why: string): never => { throw new SessionError(`No sandbox: ${why}`, 400); };
    if (!profile) return refuse(`this host has no profile ${opts.sandbox}`);
    if (!opts.managed || !opts.taskMcp?.servers.length || this.backend.name !== "tmux") return refuse("it takes a managed task on the tmux backend");
    if (!profile.sources.includes(opts.managed.source)) return refuse(`${opts.managed.source} may not use the profile ${opts.sandbox}`);
    if (!SANDBOX_ADAPTERS.includes(adapter.manifest.id)) return refuse(`${adapter.manifest.id} is not supported in one`);
    await checkSandbox(profile).catch((err: unknown) => refuse(err instanceof Error ? err.message : String(err)));
    return profile;
  }

  /** Cleanup instructions from each Bridge launch plan, run when the PTY exits. */
  readonly #bridgeCleanups = new Map<string, { adapter: InstalledAdapter; cleanup: Record<string, unknown> }>();

  #connectBridge(runtime: SessionRuntime): void {
    const { session } = runtime;
    if (!session.bridge || runtime.owner || session.status !== "running") return;
    const adapterId = session.bridge.adapter;
    runtime.owner = new BridgeOwner({
      socket: session.bridge.socket,
      ...(session.sandbox && { open: () => openOwnSocket(session.bridge!.socket) }),
      label: `session ${session.id}`,
      alive: () => session.status === "running",
      onTurn: () => this.#saveSession(runtime),
      onChange: (state: BridgeState) => {
        // A sandboxed task could claim any conversation, and with it the name another session saved.
        if (state.conversationId && !session.sandbox)
          this.#applyConversation(runtime, { harness: conversationHarness(adapterId), profile: state.profile ?? "", id: state.conversationId }, state.reason ?? "");
      },
    });
  }

  #finishBridge(runtime: SessionRuntime): void {
    const { session } = runtime;
    runtime.owner?.close();
    runtime.owner = undefined;
    if (!session.bridge) return;
    const { stateDir } = session.bridge;
    const pending = this.#bridgeCleanups.get(session.id);
    this.#bridgeCleanups.delete(session.id);
    const adapter = pending?.adapter ?? this.#bridge?.discovery.byId(session.bridge.adapter) ?? null;
    const done = () => { fs.rmSync(stateDir, { recursive: true, force: true }); fs.rmSync(cleanupFile(stateDir), { force: true }); if (session.sandbox) fs.rmSync(session.sandbox.runDir, { recursive: true, force: true }); else fs.rmSync(session.bridge!.socket, { force: true }); };
    if (!adapter) return done();
    bridgeCleanup(adapter, { cleanup: pending?.cleanup ?? storedCleanup(stateDir), stateDir }, { env: this.registry.env })
      .catch((err: unknown) => console.log(`[session ${session.id}] bridge cleanup failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(done);
  }

  create(opts: CreateOptions): Session {
    if (this.#shuttingDown) throw new SessionError("Host is shutting down", 503);
    const resolvedAgent = this.registry.resolved(opts.agent);
    if (!resolvedAgent) throw new SessionError(`unknown agent: ${opts.agent}`, 400);

    let executable = this.registry.executablePath(opts.agent);
    if (!executable) {
      throw new SessionError(`agent is not installed on this host: ${opts.agent}`, 400);
    }

    const cwd = validateCwd(opts.cwd);
    const cols = clampDimension(opts.cols, DEFAULT_COLS);
    const rows = clampDimension(opts.rows, DEFAULT_ROWS);
    const idempotencyKey = opts.idempotencyKey ? validateIdempotencyKey(opts.idempotencyKey) : null;
    // Defensive: the route checks first, but the guarantee lives here.
    if (idempotencyKey) {
      const existing = this.findByIdempotencyKey(idempotencyKey);
      if (existing) return existing;
    }
    let resume: string[] = [];
    if (opts.resume) {
      if (opts.initialPrompt !== undefined || opts.taskMcp || opts.managed)
        throw new SessionError("A resumed session takes no initial prompt or task binding", 400);
      const harness = titleHarness(executable);
      const base = [...resolvedAgent.args, ...(opts.extraArgs ?? [])];
      // Only startup options: a subcommand could change the CLI's mode.
      if (base.length && !promptHarness(executable, base))
        throw new SessionError("A resumed session takes only startup options", 400);
      resume = resumeArgs(harness, opts.resume.conversationId);
      const live = this.liveConversation(opts.agent, opts.resume.conversationId);
      if (live) return live;
    }

    const id = nanoid();
    const session: Session = {
      id,
      ...(opts.managed && {managed:opts.managed}),
      agent: opts.agent,
      cwd,
      hasLaunchLabel: Boolean(opts.label?.trim()),
      label: opts.label?.trim() || (opts.managed ? `${opts.managed.source} · ${opts.managed.taskId}` : `${path.basename(cwd)} · ${opts.agent}`),
      status: "running",
      exitCode: null,
      pid: 0,
      cols,
      rows,
      createdAt: Date.now(),
      lastOutputAt: Date.now(),
      idempotencyKey,
      ...(opts.resume && { resume: { conversationId: opts.resume.conversationId } }),
    };

    const args = [...resolvedAgent.args, ...(opts.extraArgs ?? []), ...resume];
    const env = { ...(this.registry.env as Record<string, string>) };
    // A plain PTY: the host has no Bridge, or no adapter here can launch this agent. No
    // conversation, attention or delivery is observed; the terminal is all there is.
    let child: SessionHandle;
    try {
      child = this.backend.create({ session, executable, args, env });
    } catch (err) {
      // A failed create can leave a durable interrupted intent. Surface it immediately.
      for (const recovered of this.backend.recover?.() ?? []) {
        if (!this.#sessions.has(recovered.session.id)) this.#register(recovered.session, recovered.handle);
      }
      throw err;
    }
    session.pid = child.pid;

    this.#register(session, child);
    console.log(`[session ${id}] spawned ${opts.agent} (pid ${child.pid}) in ${cwd}`);
    return session;
  }

  /** Mode and creation time of deliveries made through a binding, which it does not report. */
  readonly #bridgeDeliveries = new Map<string, { mode: SessionReceipt["mode"]; created: number }>();

  #bridgeClient(id: string) {
    const runtime = this.#sessions.get(id);
    if (!runtime?.session.bridge || runtime.session.status !== "running") return null;
    return { runtime, client: runtime.owner?.client ?? null };
  }

  #receipt(session: string, r: { deliveryId: string; state: SessionReceipt["state"]; reason?: { message: string } }): SessionReceipt {
    const meta = this.#bridgeDeliveries.get(r.deliveryId) ?? { mode: "active" as const, created: Date.now() };
    return { id: r.deliveryId, session, mode: meta.mode, state: r.state, reason: r.reason?.message ?? null, created: meta.created };
  }

  /** Delivery to a Bridge session goes to its binding, which queues and acknowledges it. */
  bridgeDeliver(id: string, body: { content: string; idempotencyKey: string; mode: SessionReceipt["mode"]; interrupt?: boolean }): Promise<SessionReceipt> | null {
    const target = this.#bridgeClient(id);
    if (!target) return null;
    const { client } = target;
    if (!this.#bridge) return Promise.reject(new SessionDeliveryError("Harness Bridge is off on this host (host.json bridge.enabled)", 409));
    if (!client) return Promise.reject(new SessionDeliveryError("The session's binding is not connected", 503));
    if (!client.has("deliver")) return Promise.reject(new SessionDeliveryError("Session has no supported chat delivery adapter", 409));
    return client.deliver({ content: body.content, idempotencyKey: body.idempotencyKey, mode: body.mode, ...(body.interrupt && { interrupt: true }) }).then((r) => {
      if (!this.#bridgeDeliveries.has(r.deliveryId)) {
        this.#bridgeDeliveries.set(r.deliveryId, { mode: body.mode, created: Date.now() });
        // Insertion order is age order: keep the newest, enough for any receipt still being polled.
        for (const key of this.#bridgeDeliveries.keys()) {
          if (this.#bridgeDeliveries.size <= MAX_DELIVERY_RECEIPTS) break;
          this.#bridgeDeliveries.delete(key);
        }
      }
      return this.#receipt(id, r);
    }, (err: unknown) => {
      if (err instanceof BridgeRequestError) throw new SessionDeliveryError(err.message, err.code === "conflict" || err.code === "unsupported" ? 409 : err.code === "busy" ? 429 : err.code === "invalid_input" ? 400 : 502);
      throw new SessionDeliveryError("The session's binding did not answer", 503);
    });
  }

  bridgeReceipt(id: string, delivery: string): Promise<SessionReceipt | undefined> | null {
    const target = this.#bridgeClient(id);
    if (!target) return null;
    if (!target.client) return Promise.reject(new SessionDeliveryError("The session's binding is not connected", 503));
    return target.client.deliveryStatus(delivery).then((r) => this.#receipt(id, r), (err: unknown) => {
      if (err instanceof BridgeRequestError && err.code === "not_found") return undefined;
      throw new SessionDeliveryError("The session's binding did not answer", 503);
    });
  }

  #register(session: Session, child: SessionHandle): void {
    const id = session.id;
    const runtime: SessionRuntime = {
      session,
      pty: child,
      scrollback: new RingBuffer(this.hostConfig.scrollbackBytes),
      subscribers: new Set(),
      exitWaiters: new Set(),
      display: null,
    };
    this.#sessions.set(id, runtime);
    if (session.status === "exited") this.recordExit?.(session);
    if (this.#bridge) this.#connectBridge(runtime);
    if (!this.backend.persistent) this.ledger.add({ id, pid: child.pid, agent: session.agent, cwd: session.cwd, startedAt: session.createdAt });

    child.onData((data) => {
      const chunk = data;
      runtime.scrollback.append(chunk);
      session.lastOutputAt = Date.now();
      for (const sub of runtime.subscribers) {
        try {
          sub.onData(chunk);
        } catch {
          /* a broken subscriber must not stall the pty */
        }
      }
    });

    child.onExit((exitCode) => {
      session.status = "exited";
      session.exitCode = exitCode;
      session.lastOutputAt = Date.now();
      delete session.attentionRequest;
      // The ledger entry is cleared here rather than when a kill is *requested*, so a
      // process that refuses to die stays on record and is reported as an orphan.
      if (!this.backend.persistent) this.ledger.remove(id);
      if (session.sandbox && session.bridge) {
        try { session.failure = fs.readFileSync(path.join(session.bridge.stateDir, SANDBOX_FAILURE), "utf8"); } catch { /* it ran */ }
      }
      this.backend.save?.(session);
      this.#finishBridge(runtime);
      this.recordExit?.(session);
      for (const sub of runtime.subscribers) {
        try {
          sub.onExit(exitCode);
        } catch {
          /* ignore */
        }
      }
      for (const waiter of runtime.exitWaiters) waiter();
      runtime.exitWaiters.clear();
      console.log(`[session ${id}] ${session.agent} ${runtime.stopRequested ? "stopped on request" : "exited"} with code ${exitCode}`);
    });

  }

  write(id: string, data: string): void {
    const runtime = this.#require(id);
    if (runtime.session.status !== "running") return;
    // The binding decides what keystrokes mean (e.g. one that answers a dialog).
    const client = runtime.owner?.client;
    if (client?.has("observeInput")) client.observeInput(Buffer.from(data)).catch(() => {});
    runtime.pty.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const runtime = this.#require(id);
    if (runtime.session.status !== "running" && !runtime.pty.snapshot) return;
    const c = clampDimension(cols, DEFAULT_COLS);
    const r = clampDimension(rows, DEFAULT_ROWS);
    if (c === runtime.session.cols && r === runtime.session.rows) return;
    try {
      runtime.pty.resize(c, r);
    } catch (err: unknown) {
      // Racing a process that is exiting; harmless.
      console.error(`[session ${id}] resize failed:`, err);
      return;
    }
    runtime.session.cols = c;
    runtime.session.rows = r;
    this.backend.save?.(runtime.session);
  }

  /**
   * Replay the scrollback to a new subscriber and then stream live. Returns an
   * unsubscribe function.
   *
   * The replay and the subscription are registered together, synchronously, so no
   * output can slip through the gap between them.
   */
  attach(id: string, sub: Subscriber): () => void {
    const runtime = this.#require(id);
    const replay = runtime.scrollback.read();
    runtime.subscribers.add(sub);
    if (replay.length > 0) sub.onData(replay);
    if (runtime.session.status === "exited") sub.onExit(runtime.session.exitCode);
    return () => {
      runtime.subscribers.delete(sub);
    };
  }

  /**
   * SIGTERM, then SIGKILL after a grace period if it is still alive.
   *
   * The returned promise settles when the process is actually gone. Callers that owe
   * an immediate HTTP response can ignore it; shutdown must await it, or the daemon
   * exits before the escalation runs and leaves the very orphans it meant to avoid.
   *
   * Throws synchronously for an unknown id, so routes can still answer 404.
   */
  kill(id: string): Promise<void> {
    const runtime = this.#require(id);
    if (runtime.session.status === "exited") {
      this.backend.forget?.(id);
      this.ledger.remove(id);
      this.#sessions.delete(id);
      return Promise.resolve();
    }
    return this.#terminate(runtime).then(() => {
      this.backend.forget?.(id);
      this.#sessions.delete(id);
    });
  }

  async #terminate(runtime: SessionRuntime): Promise<void> {
    const id = runtime.session.id;
    runtime.stopRequested = true;
    try {
      this.#signal(runtime, false);
    } catch (err: unknown) {
      console.error(`[session ${id}] terminate failed:`, err);
    }
    if (await this.#waitForExit(runtime, KILL_GRACE_MS)) return;

    console.log(`[session ${id}] still alive after first signal; escalating`);
    try {
      this.#signal(runtime, true);
    } catch {
      /* already gone */
    }
    if (!(await this.#waitForExit(runtime, KILL_ESCALATION_MS))) {
      runtime.session.recovery = "Termination not confirmed; session retained for retry";
      throw new Error(runtime.session.recovery);
    }
  }

  /**
   * Ask a pty to die, in the way the platform actually supports — which differs
   * enough between Windows and POSIX that it lives in platform/. `force` is the
   * escalation step, reached after the grace period when the first attempt did not
   * take.
   */
  #signal(runtime: SessionRuntime, force: boolean): void {
    runtime.pty.signal(force);
  }

  #waitForExit(runtime: SessionRuntime, ms: number): Promise<boolean> {
    if (runtime.session.status === "exited") return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        runtime.exitWaiters.delete(waiter);
        resolve(false);
      }, ms);
      const waiter = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      runtime.exitWaiters.add(waiter);
    });
  }

  /**
   * Direct backends terminate and await children. Persistent backends release only
   * attachments; the independently supervised owner retains the workload.
   */
  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    if (this.backend.persistent) {
      for (const runtime of this.#sessions.values()) runtime.pty.disconnect();
      this.backend.close?.();
      return;
    }
    await Promise.all(
      [...this.#sessions.keys()].map((id) =>
        this.kill(id).catch((err: unknown) => console.error(`[session ${id}] kill failed:`, err)),
      ),
    );
  }

  #require(id: string): SessionRuntime {
    const runtime = this.#sessions.get(id);
    if (!runtime) throw new SessionError(`unknown session: ${id}`, 404);
    return runtime;
  }
}

/** Delivery receipts kept for mode and creation time; older ones read as mode "active". */
const MAX_DELIVERY_RECEIPTS = 1000;

/** The launch plan's cleanup instructions, stored beside (not in) the adapter's state directory. */
function cleanupFile(stateDir: string): string {
  return `${stateDir}.cleanup.json`;
}

function storedCleanup(stateDir: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(cleanupFile(stateDir), "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
