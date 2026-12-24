import fs from "node:fs";
import path from "node:path";

import { DeliveryVersions } from "./delivery/versions.js";
import { adapterFile, vibePython } from "./tasks/adapters.js";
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
import { SessionDeliveries, SessionDeliveryError, type SessionReceipt } from "./session-delivery.js";
import { ConversationTitles, attentionFile, claudeAttentionHooks, claudeTitleHook, mergeHooks, readAttention, piTitleExtension, conversationKey, observerFile, prepareObserver, readObservation, titleHarness } from "./titles.js";
import type { HostConfig, Session } from "./types.js";
import type { BridgeAdapters } from "./bridge/adapters.js";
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
  /** Last scrollback scan, reused until new output or a new terminal title makes it stale. */
  display: { at: number; title: string | undefined; fields: DisplayFields } | null;
  /** Inode and mtime of the observer file last applied, so an unchanged file is one stat. */
  observed: string;
  /**
   * When the operator last pressed a key that answers a Claude dialog. Claude runs no
   * hook when a permission prompt is refused (Esc or "No"), so the report it made when
   * the prompt opened is set aside by the keystroke that closed it instead.
   */
  answeredAt: number;
  /** The owner connection to this PTY's Bridge binding, for sessions launched through the Bridge. */
  owner?: BridgeOwner;
};

/**
 * Conversation keys predate the Bridge and use the old harness names, so titles saved for a
 * conversation survive the move. Adapters not listed here key by their own id.
 */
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

export class SessionManager {
  readonly #sessions = new Map<string, SessionRuntime>();
  #shuttingDown = false;
  readonly #dir = configDir();
  readonly #versions = DeliveryVersions.in(this.#dir);
  readonly #titles = new ConversationTitles(path.join(this.#dir, "conversation-titles.json"));
  /** Follow-up delivery to operator-launched PTYs; see session-delivery.ts. */
  readonly deliveries: SessionDeliveries;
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
    this.deliveries = new SessionDeliveries(hostConfig.token);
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
   * Remove observer files left by PTYs that ended while no daemon was running. Called
   * once by the daemon at startup, never from the constructor: tests and the recovery
   * CLI build managers that do not see every live session.
   */
  sweepTitleObservers(): void {
    try {
      const dir = path.dirname(observerFile(this.#dir, "x"));
      for (const name of fs.readdirSync(dir)) {
        const live = this.#sessions.get(name.split(".")[0]!);
        if (!live || live.session.status !== "running") fs.rmSync(path.join(dir, name), { force: true });
      }
    } catch { /* no observer directory yet */ }
  }

  list(): Session[] {
    for (const { session, handle } of this.backend.recover?.() ?? []) {
      if (!this.#sessions.has(session.id)) this.#register(session, handle);
    }
    return [...this.#sessions.values()].map((r) => this.#decorate(this.#observe(r)));
  }

  get(id: string): Session | null {
    const runtime = this.#sessions.get(id);
    return runtime ? this.#decorate(this.#observe(runtime)) : null;
  }

  /**
   * Apply the conversation the harness last reported for this PTY.
   *
   * A changed conversation ID (resume, clear, new) replaces the displayed user title with
   * the one saved for the new conversation, or drops it so the launch and harness
   * titles show through. The first observation instead adopts an existing PTY title for
   * that conversation, so naming a terminal before its hook reports is not lost, unless
   * it reports clear/new/fork: then the named conversation is not the one reported.
   */
  #observe(runtime: SessionRuntime): SessionRuntime {
    const { session } = runtime;
    if (session.status !== "running") return runtime;
    const file = observerFile(this.#dir, session.id);
    let stamp: string;
    // The hook replaces the file by rename, so a new report is always a new inode.
    try { const st = fs.statSync(file); stamp = `${st.ino}:${st.mtimeMs}`; } catch { return runtime; }
    if (stamp === runtime.observed) return runtime;
    runtime.observed = stamp;
    const seen = readObservation(file);
    if (!seen) return runtime;
    this.#applyConversation(runtime, { harness: seen.harness, profile: seen.profile, id: seen.id }, seen.source);
    return runtime;
  }

  #applyConversation(runtime: SessionRuntime, next: NonNullable<Session["conversation"]>, source: string): void {
    const { session } = runtime;
    const previous = session.conversation;
    if (previous && conversationKey(previous) === conversationKey(next)) return;
    try {
      const saved = this.#titles.get(next);
      // clear/new/fork always begin a different conversation than the one that was named.
      const fresh = ["clear", "new", "fork"].includes(source);
      if (!previous && session.customTitle && saved === undefined && !fresh) this.#titles.set(next, session.customTitle);
      else if (saved !== undefined) session.customTitle = saved;
      else delete session.customTitle;
      session.conversation = next;
      this.backend.save?.(session);
      console.log(`[session ${session.id}] conversation ${source || "changed"}: ${next.id}${session.customTitle ? ` (title "${session.customTitle}")` : ""}`);
    } catch (err) {
      console.log(`[session ${session.id}] conversation title update failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  setCustomTitle(id: string, title: string | null): void {
    const runtime = this.#sessions.get(id);
    if (!runtime) throw new SessionError("Unknown session", 404);
    // Bind the title to whichever conversation is on screen now, not the one before.
    this.#observe(runtime);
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

  /**
   * Attach the agent's cosmetic display fields to a copy of the session.
   *
   * A copy because `session` is persisted metadata on the tmux backend, and these
   * fields are derived per response rather than stored. Rescanned only when there has
   * been new output since the last scan, so an idle fleet costs one cache read per poll.
   * Failure is silence by design (spec §2): a row renders with whatever it already had.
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
    if (session.status === "running" && runtime.owner) {
      attention = runtime.owner.state.attention ?? undefined;
      if (runtime.owner.client?.has("deliver") && !session.managed) delivery = "bridge-v1";
      if (runtime.owner.state.title) fields = { ...fields, title: runtime.owner.state.title };
    } else if (session.status === "running") {
      const open = readAttention(attentionFile(this.#dir, session.id));
      if (open && open.since > runtime.answeredAt) attention = open;
    }
    return { ...session, ...fields, ...(attention && { attention }), ...(delivery && { delivery }), titles: {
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
   * Task launches and initial prompts still take the legacy path.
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
    const task = opts.taskMcp?.delivery === "bridge-v1";
    if (!bridge || (opts.taskMcp && !task) || (opts.managed && !task) || opts.initialPrompt !== undefined) {
      if (task) throw new SessionError("bridge-v1 task launches need a Bridge host and send their prompt as a delivery", 400);
      return null;
    }
    // Tool names in the task API are harness-specific today, so tool-restricted launches stay legacy.
    if (task && opts.taskMcp!.tools) throw new SessionError("bridge-v1 task launches do not take tools yet", 400);
    const executable = this.registry.executablePath(opts.agent);
    const adapterId = this.registry.config.agents[opts.agent]?.adapter;
    const adapter = executable ? bridge.forExecutable(executable, adapterId) : null;
    if (!executable || !adapter) {
      if (task) throw new SessionError("No Bridge adapter for this agent", 400);
      return null;
    }
    const probed = await bridge.probe(executable, adapterId);
    const needs = opts.resume ? ["launch", "resume"] : task ? ["launch", "deliver", "mcp"] : ["launch"];
    if (task && !(probed?.installed && needs.every((c) => probed.capabilities.includes(c))))
      throw new SessionError(`${adapter.manifest.id} cannot take Bridge task launches here`, 400);
    if (!probed?.installed || !needs.every((c) => probed.capabilities.includes(c))) return null;
    return { adapter, executable };
  }

  async #createBridge(opts: CreateOptions, adapter: InstalledAdapter, executable: string, idempotencyKey: string | null): Promise<Session> {
    if (this.#shuttingDown) throw new SessionError("Host is shutting down", 503);
    const resolvedAgent = this.registry.resolved(opts.agent);
    if (!resolvedAgent) throw new SessionError(`unknown agent: ${opts.agent}`, 400);
    const cwd = validateCwd(opts.cwd);
    if (opts.resume && !CONVERSATION_ID.test(opts.resume.conversationId))
      throw new SessionError("conversationId must be the harness's full conversation ID", 400);
    const id = nanoid();
    const socket = path.join(bridgeSocketDir(), `${id}.sock`);
    const stateDir = path.join(this.#dir, "bridge", id);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const generation = 1;
    const task = opts.taskMcp?.delivery === "bridge-v1" ? opts.taskMcp : undefined;
    const request = {
      session: { id, generation }, executable, cwd, mode: task ? "managed" as const : "interactive" as const,
      extraArgs: [...resolvedAgent.args, ...(opts.extraArgs ?? [])], binding: { socket }, stateDir,
      ...(opts.resume && { conversationId: opts.resume.conversationId }),
      ...(task?.model && { model: task.model }),
      // The header is "Bearer <token>" from SWITCHBOARD_MCP_AUTHORIZATION, which the tmux start script
      // derives from the gate's token file (see mcpToken below): never in argv or an adapter-written file.
      ...(task && { mcpServers: task.servers.map((s) => ({ name: s.name, transport: "http" as const, url: s.url, headers: { Authorization: { env: "SWITCHBOARD_MCP_AUTHORIZATION" } } })) }),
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
    const session: Session = {
      id,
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
    let child: SessionHandle;
    try {
      child = this.backend.create({ session, executable: plan.argv[0]!, args: plan.argv.slice(1), env, ...(task && { mcpToken: task.token }) });
    } catch (err) {
      this.#bridgeCleanups.delete(id);
      fs.rmSync(stateDir, { recursive: true, force: true });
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

  /** Cleanup instructions from each Bridge launch plan, run when the PTY exits. */
  readonly #bridgeCleanups = new Map<string, { adapter: InstalledAdapter; cleanup: Record<string, unknown> }>();

  #connectBridge(runtime: SessionRuntime): void {
    const { session } = runtime;
    if (!session.bridge || runtime.owner || session.status !== "running") return;
    const adapterId = session.bridge.adapter;
    runtime.owner = new BridgeOwner({
      socket: session.bridge.socket,
      label: `session ${session.id}`,
      alive: () => session.status === "running",
      onChange: (state: BridgeState) => {
        if (state.conversationId)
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
    const done = () => { fs.rmSync(stateDir, { recursive: true, force: true }); fs.rmSync(session.bridge!.socket, { force: true }); };
    if (!adapter) return done();
    bridgeCleanup(adapter, { cleanup: pending?.cleanup ?? {}, stateDir }, { env: this.registry.env })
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
      // Like managed prompts, only startup options: a subcommand could change the CLI's mode.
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
    const harness = titleHarness(executable);
    const usesRelay = harness === "codex" || harness === "vibe";
    const vibeResume = harness === "vibe" &&
      ((args.length === 1 && ["--resume", "-c", "--continue"].includes(args[0]!)) ||
        (args.length === 2 && args[0] === "--resume"));
    const observeRelay = usesRelay && this.backend.name === "tmux" &&
      (opts.taskMcp ? opts.taskMcp.delivery === `${harness}-v1` :
        (vibeResume || opts.resume !== undefined || promptHarness(executable, args) === harness) && this.#versions.forAgent(harness, executable)?.status === "verified");
    if (harness && (!usesRelay || observeRelay)) {
      // Cosmetic: a title observer that cannot be prepared must not block the launch.
      try {
        const file = prepareObserver(this.#dir, id);
        env.SWITCHBOARD_TITLE_FILE = file;
        const attention = attentionFile(this.#dir, id);
        fs.rmSync(attention, { force: true });
        env.SWITCHBOARD_ATTENTION_FILE = attention;
        // Task launches carry their own validated flags; configureMcp adds the observer there.
        if (opts.taskMcp) { /* configureMcp */ }
        else if (harness === "codex") {
          args.unshift(adapterFile("codex-delivery.mjs"), "--session", executable);
          executable = process.execPath;
          this.#enableDelivery(session, env, "codex-v1");
        }
        else if (harness === "vibe") {
          const python = vibePython(executable);
          if (python) {
            env.VIBE_INVOCATION_BIN ??= executable;
            args.unshift("-I", adapterFile("vibe_delivery.py"), "--session");
            executable = python;
            this.#enableDelivery(session, env, "vibe-v1");
          }
        }
        else if (harness === "pi") args.push("--extension", piTitleExtension());
        else {
          const settings = file.replace(/\.json$/, ".settings.json");
          fs.writeFileSync(settings, JSON.stringify({ hooks: mergeHooks({ SessionStart: [{ hooks: [claudeTitleHook()] }] }, claudeAttentionHooks()) }), { mode: 0o600 });
          args.push("--settings", settings);
        }
      } catch (err) {
        console.log(`[session ${id}] title observer unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    let child: SessionHandle;
    try {
      child = this.backend.create({
        session, executable, initialPrompt: opts.initialPrompt, taskMcp:opts.taskMcp, args, env,
      });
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

  /**
   * An operator PTY whose adapter accepts follow-up prompts. Processes inside it (and the
   * adapter) find their session and a token valid for it alone in the environment.
   */
  #enableDelivery(session: Session, env: Record<string, string>, adapter: "codex-v1" | "vibe-v1"): void {
    session.delivery = adapter;
    env.SWITCHBOARD_SESSION_ID = session.id;
    env.SWITCHBOARD_DELIVERY_ORIGIN = "http://127.0.0.1:" + this.hostConfig.port;
    env.SWITCHBOARD_DELIVERY_PATH = `/sessions/${session.id}/delivery/`;
    env.SWITCHBOARD_DELIVERY_TOKEN = this.deliveries.token(session.id);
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
    if (!client) return Promise.reject(new SessionDeliveryError("The session's binding is not connected", 503));
    if (!client.has("deliver")) return Promise.reject(new SessionDeliveryError("Session has no supported chat delivery adapter", 409));
    return client.deliver({ content: body.content, idempotencyKey: body.idempotencyKey, mode: body.mode, ...(body.interrupt && { interrupt: true }) }).then((r) => {
      if (!this.#bridgeDeliveries.has(r.deliveryId)) this.#bridgeDeliveries.set(r.deliveryId, { mode: body.mode, created: Date.now() });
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

  /** Whether a follow-up prompt can be queued for this PTY. */
  acceptsDelivery(id: string): boolean {
    const session = this.#sessions.get(id)?.session;
    return !!session && session.status === "running" && !!session.delivery && !session.managed;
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
      observed: "",
      answeredAt: 0,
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
      // The ledger entry is cleared here rather than when a kill is *requested*, so a
      // process that refuses to die stays on record and is reported as an orphan.
      if (!this.backend.persistent) this.ledger.remove(id);
      this.backend.save?.(session);
      this.deliveries.close(id);
      this.#finishBridge(runtime);
      // The conversation's title stays in the map; only this PTY's report files go.
      for (const f of [observerFile(this.#dir, id), observerFile(this.#dir, id).replace(/\.json$/, ".settings.json"), attentionFile(this.#dir, id)])
        fs.rmSync(f, { force: true });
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
      console.log(`[session ${id}] ${session.agent} exited with code ${exitCode}`);
    });

  }

  write(id: string, data: string): void {
    const runtime = this.#require(id);
    if (runtime.session.status !== "running") return;
    // Enter, a lone Esc or a number key closes a Claude dialog; arrows and typing do not.
    const client = runtime.owner?.client;
    if (client) {
      // The binding decides what keystrokes mean (e.g. one that answers a dialog).
      if (client.has("observeInput")) client.observeInput(Buffer.from(data)).catch(() => {});
    } else if (runtime.session.conversation?.harness === "claude" && (data.includes("\r") || data === "\x1b" || /^[1-9]$/.test(data)))
      runtime.answeredAt = Date.now();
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
