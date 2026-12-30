import { isDeliveryAdapter } from "./tasks/adapters.js";
import fs from "node:fs";
import { object, toolName } from "./tasks/launch-request.js";
import type { Binding } from "./tasks/result-mcp.js";
import path from "node:path";
import { configDir } from "./config.js";
import { MAX_IMAGE_BYTES, savePastedImage } from "./pasted-images.js";
import { authorizeIntake, submission, registerTaskIntake } from "./tasks/intake.js";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";

import { parseAgentsPayload } from "./agentsvalidate.js";
import { bearerToken, tokenMatches } from "./auth.js";
import { ClaimRegistry, type EvictableSocket } from "./claim.js";
import { logSlowAsync } from "./latency.js";
import type { SessionLedger } from "./ledger.js";
import type { AgentRegistry } from "./registry.js";
import { SessionError, type SessionManager } from "./sessions.js";
import { registerSessionDelivery } from "./session-delivery.js";
import { registerBridgeProxy } from "./bridge/proxy.js";
import type { AgentsConfigResponse, HealthResponse, HostConfig, Session } from "./types.js";
import { scanWorkspaces } from "./workspaces.js";

/**
 * Above this many bytes queued on a socket, output is dropped rather than buffered.
 * A phone on a bad link must not be able to grow the daemon's heap without bound.
 *
 * The drop is announced in the stream rather than done silently: a full-screen TUI
 * repaints and recovers, but scrolling output would just be quietly missing lines,
 * and a terminal that lies about what a command printed is worse than one that
 * admits a gap. The scrollback ring buffer is unaffected, so reconnecting replays
 * the real output.
 */
const MAX_SOCKET_BACKLOG_BYTES = 8 * 1024 * 1024;
const DROP_NOTICE = Buffer.from(
  "\r\n\u001b[33m[switchboard] output dropped — link too slow; reconnect to replay\u001b[0m\r\n",
  "utf8",
);
const RESUME_NOTICE = Buffer.from("\r\n\u001b[33m[switchboard] output resumed\u001b[0m\r\n", "utf8");

// --- latency diagnostics (src/latency.ts has the story) --------------------
/**
 * A snapshot capture spawns a tmux subprocess per repaint, and typing makes one
 * per keystroke batch. This is the ceiling for echo latency on a healthy host;
 * beyond it the daemon names itself as the cause (as opposed to the link).
 */
const SNAPSHOT_SLOW_MS = 150;
/**
 * A snapshot frame this big already queued on the socket means the client is
 * draining slower than the workload renders — the network, not the host. Well
 * under the 8MB drop ceiling so it distinguishes the two before output is lost.
 */
const SLOW_LINK_BYTES = 1024 * 1024;

export type ServerDeps = {
  hostConfig: HostConfig;
  registry: AgentRegistry;
  sessions: SessionManager;
  ledger: SessionLedger;
  claims: ClaimRegistry;
  exits?:import("./tasks/managed-exits.js").ManagedExits;
  version: string;
  /** Keep-active catalog; present with the Bridge. */
  keep?: import("./persistence.js").KeepActive;
  /** Present when host.json enables the Bridge. */
  bridge?: import("./bridge/adapters.js").BridgeAdapters;
};

type IdParams = { id: string };
type StreamQuery = { token?: string; clientId?: string; clientLabel?: string; display?: string };
type ClaimBody = { clientId?: unknown; clientLabel?: unknown };

type CreateSessionBody = {
  requiredBackend?: unknown;
  initialPrompt?: unknown;
  taskMcp?: unknown;
  sandbox?: unknown;
  managed?:unknown;
  managedRoot?: unknown;
  agent?: unknown;
  cwd?: unknown;
  cols?: unknown;
  rows?: unknown;
  extraArgs?: unknown;
  idempotencyKey?: unknown;
  label?: unknown;
  resume?: unknown;
};

type KillOrphansBody = { ids?: unknown; force?: unknown };
type ForceQuery = { force?: string };

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

function asStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  // The token is the gate and the tailnet is the network boundary, so the browser
  // origin is not a meaningful restriction here.
  await app.register(cors, {
    origin: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "X-Switchboard-Source"],
  });
  await app.register(websocket);

  // Clients routinely send `Content-Type: application/json` on bodyless requests
  // (DELETE, in particular). Fastify's default parser rejects that as an empty JSON
  // body; treat it as "no body" instead of returning a baffling 400.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = typeof body === "string" ? body.trim() : "";
    if (text === "") {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(text) as unknown);
    } catch {
      done(new SessionError("invalid JSON body", 400), undefined);
    }
  });

  app.setErrorHandler((err: unknown, _req, reply) => {
    if (err instanceof SessionError) {
      void reply.code(err.status).send({ error: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : "internal error";
    // Fastify surfaces malformed JSON bodies and bad params through here too.
    const status =
      typeof err === "object" && err !== null && typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    if (status >= 500) console.error("[http]", err);
    void reply.code(status).send({ error: message });
  });

  const applications = deps.hostConfig.taskApplications ?? {};
  const generic = deps.hostConfig.sessionBackend === "tmux";
  let launchConfig = deps.hostConfig.taskLaunch;
  if (generic) {
    const origin = "http://127.0.0.1:" + deps.hostConfig.port;
    const hosts = { ...launchConfig?.hosts };
    let host = Object.keys(hosts).find(id => hosts[id]?.url === origin && hosts[id]?.token === deps.hostConfig.token);
    if (!host) {
      host = "local";
      while (Object.hasOwn(hosts, host)) host += "_";
      hosts[host] = { url: origin, token: deps.hostConfig.token };
    }
    const cwd = path.join(configDir(), "task-workspace");
    fs.mkdirSync(cwd, {recursive: true, mode: 0o700});
    launchConfig = { ...launchConfig, hosts, applications: launchConfig?.applications ?? Object.create(null),
      genericWorker: {host, cwd, reservedSources: Object.keys(applications),
        agents: () => deps.registry.list().map(agent => agent.name).filter(name => /^[a-zA-Z0-9_-]{1,64}$/.test(name))} };
  }
  let taskStore: import("./tasks/store.js").TaskStore | undefined;
  if (generic || deps.hostConfig.taskIntakeKey || Object.keys(applications).length) {
    const { TaskStore } = await import("./tasks/store.js");
    const store = new TaskStore(path.join(configDir(), "tasks.sqlite"), process.env.OPENROUTER_API_KEY, deps.hostConfig.taskGate);
    store.recoverIntake();
    taskStore = store;
    store.mcp.register(app,launchConfig);
    if(launchConfig && !launchConfig.mcpBaseUrl && Object.values(launchConfig.hosts).every(host =>
      ["localhost","127.0.0.1","[::1]"].includes(new URL(host.url).hostname)))
      launchConfig.mcpBaseUrl="http://127.0.0.1:"+deps.hostConfig.port;
    const dispatcher = launchConfig && store.dispatcher(launchConfig);
    if (dispatcher) {
      app.addHook("onListen", async () => dispatcher.start());
      app.addHook("preClose", async () => dispatcher.stop());
    }
    app.addHook("onClose", async () => { await store.gate.drain(); store.close(); });
    await registerTaskIntake(app, deps.hostConfig.taskIntakeKey, store, launchConfig);
  }

  // --- unauthenticated ------------------------------------------------------
  // /health is deliberately open: it is how the client tells "host offline" apart
  // from "host reachable, token wrong".
  app.get("/health", async (): Promise<HealthResponse> => withBridge({
    hostLabel: deps.hostConfig.hostLabel,
    platform: process.platform,
    version: deps.version,
    agents: deps.registry.list(),
    taskHistory:!!taskStore, taskMcpVersion:1,
    sessionCount: deps.sessions.count,
    sessionBackend: deps.hostConfig.sessionBackend ?? "direct",
  }));

  /** Adds the Bridge adapters and each agent's cached probe. A probe still running is left out. */
  async function withBridge(health: HealthResponse): Promise<HealthResponse> {
    const bridge = deps.bridge;
    if (!bridge) return health;
    const settled = async (p: Promise<import("./bridge/adapters.js").BridgeProbe> | null) =>
      p && (await Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), 50))]));
    const agents = await Promise.all(health.agents.map(async (a) => {
      const executable = deps.registry.executablePath(a.name);
      const probed = executable ? await settled(bridge.probe(executable, deps.registry.config.agents[a.name]?.adapter)) : null;
      return probed ? { ...a, bridge: probed } : a;
    }));
    return { ...health, agents, ...(deps.hostConfig.bridge?.tasks && { bridgeTasks: true, sandboxes: Object.keys(deps.hostConfig.sandboxes ?? {}) }), bridge: { adapters: bridge.discovery.adapters.map((x) => ({ id: x.manifest.id, revision: x.manifest.revision, executables: x.manifest.executables })) } };
  }

  // --- websocket stream -----------------------------------------------------
  // Registered outside the authenticated scope because browsers cannot set headers
  // on a WebSocket; the token arrives as a query parameter instead.
  app.get<{ Params: IdParams; Querystring: StreamQuery }>(
    "/sessions/:id/stream",
    {
      websocket: true,
      onRequest: async (req: FastifyRequest<{ Querystring: StreamQuery }>, reply: FastifyReply) => {
        if (!tokenMatches(deps.hostConfig.token, req.query.token)) {
          return reply.code(401).send({ error: "unauthorized" });
        }
        // The lock is checked before the upgrade, so a non-claimant gets a plain
        // 403 rather than a socket that opens and is immediately severed.
        const clientId = req.query.clientId ?? "";
        if (!deps.claims.mayAttach(clientId)) {
          return reply.code(403).send({
            error: "another client holds this host",
            claimedBy: deps.claims.current?.clientLabel ?? null,
          });
        }
      },
    },
    (socket, req) => {
      const { id } = req.params;
      const clientId = req.query.clientId ?? "";
      const clientLabel = req.query.clientLabel ?? "a client";

      // Registering may implicitly claim an unclaimed host — see ClaimRegistry.
      const evictable: EvictableSocket = {
        evict: (reason: string) => {
          if (socket.readyState === socket.OPEN) {
            socket.send(JSON.stringify({ type: "evicted", reason }));
            socket.close(4003, reason);
          }
        },
      };
      deps.claims.register(clientId, clientLabel, evictable);

      let dropping = false;
      let linkLagged = false;
      let detach: (() => void) | null = null;
      let snapshotMode = false;
      let snapshotTimer: NodeJS.Timeout | undefined;
      let capturing = false;
      let dirty = false;
      let previousSnapshot = "";
      let previousHistory: string | undefined;
      // The sequence number of the last clipboard copy this socket forwarded.
      // The latest copy rides on every frame; the text is stripped from the
      // wire once a socket has seen its sequence, so one big copy is not
      // re-sent with every keystroke frame that follows it.
      let previousClipboardSeq: number | undefined;
      let disposed = false;
      let pendingExit: number | null | undefined;
      let interactiveUntil = 0;
      const scheduleSnapshot = (): void => {
        dirty = true;
        if (disposed || capturing || snapshotTimer) return;
        snapshotTimer = setTimeout(() => {
          snapshotTimer = undefined;
          void sendSnapshot();
        }, Date.now() < interactiveUntil ? 0 : 100);
      };
      const sendSnapshot = async (): Promise<void> => {
        if (disposed || socket.readyState !== socket.OPEN) return;
        if (socket.bufferedAmount > MAX_SOCKET_BACKLOG_BYTES) {
          scheduleSnapshot();
          return;
        }
        capturing = true;
        dirty = false;
        try {
          const startedAt = performance.now();
          const frame = await deps.sessions.snapshot(id);
          if (disposed || socket.readyState !== socket.OPEN) return;
          const clipboard = frame?.clipboard;
          const outbound = clipboard && clipboard.seq !== previousClipboardSeq ? frame : { ...frame, clipboard: undefined };
          if (clipboard && clipboard.seq !== previousClipboardSeq) previousClipboardSeq = clipboard.seq;
          const data = JSON.stringify(outbound);
          logSlowAsync(
            `snapshot for ${id}`,
            startedAt,
            SNAPSHOT_SLOW_MS,
            `${data.length}-byte frame, ${socket.bufferedAmount} bytes already queued on the link`,
          );
          if (data !== previousSnapshot) {
            // Most token updates only change the screen. Do not resend thousands
            // of identical history lines on every keystroke or cursor update.
            socket.send(outbound && outbound.history === previousHistory
              ? JSON.stringify({ ...outbound, history: undefined }) : data);
            previousHistory = outbound?.history;
            previousSnapshot = data;
          }
          if (pendingExit !== undefined) {
            socket.send(JSON.stringify({ type: "exit", exitCode: pendingExit }));
            pendingExit = undefined;
          }
          // Backlog between the drop ceiling and a drained socket is the link
          // falling behind — report the transition, not every frame of it.
          if (socket.bufferedAmount > SLOW_LINK_BYTES) {
            if (!linkLagged) {
              linkLagged = true;
              console.log(`[ws ${id}] client link is the bottleneck: ${socket.bufferedAmount} bytes queued and growing`);
            }
          } else {
            linkLagged = false;
          }
        } catch {
          // Never silently strand the browser on stale output. Reconnect retries
          // capture and the access probe distinguishes a deleted session.
          if (!disposed) socket.close(1011, "terminal capture unavailable");
        } finally {
          capturing = false;
          if (dirty && !disposed) scheduleSnapshot();
        }
      };
      try {
        snapshotMode = req.query.display === "snapshot" && deps.sessions.supportsSnapshots(id);
        detach = deps.sessions.attach(id, {
          onData: (chunk) => {
            if (socket.readyState !== socket.OPEN) return;
            if (snapshotMode) { scheduleSnapshot(); return; }
            if (socket.bufferedAmount > MAX_SOCKET_BACKLOG_BYTES) {
              if (!dropping) {
                dropping = true;
                socket.send(DROP_NOTICE);
                console.error(`[ws ${id}] backlog over ${MAX_SOCKET_BACKLOG_BYTES} bytes; dropping output`);
              }
              return;
            }
            if (dropping) {
              dropping = false;
              socket.send(RESUME_NOTICE);
            }
            socket.send(chunk);
          },
          onExit: (exitCode) => {
            if (socket.readyState !== socket.OPEN) return;
            if (snapshotMode) { pendingExit = exitCode; scheduleSnapshot(); return; }
            socket.send(JSON.stringify({ type: "exit", exitCode }));
          },
        });
        if (snapshotMode) scheduleSnapshot();
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "attach failed";
        socket.send(JSON.stringify({ type: "error", message }));
        socket.close(4404, message);
        return;
      }

      socket.on("message", (raw: Buffer, isBinary: boolean) => {
        // Client -> server is JSON text frames only; binary from the client is not
        // part of the protocol and is ignored rather than written to the pty.
        if (isBinary) return;
        let msg: unknown;
        try {
          msg = JSON.parse(raw.toString("utf8"));
        } catch {
          return;
        }
        if (typeof msg !== "object" || msg === null) return;
        const m = msg as Record<string, unknown>;
        try {
          if (m["type"] === "input" && typeof m["data"] === "string") {
            // Echo and cursor movement should not wait behind the bulk-output
            // batching timer. Keep this lane open for delayed application redraws.
            interactiveUntil = Date.now() + 500;
            if (snapshotMode && snapshotTimer) {
              clearTimeout(snapshotTimer);
              snapshotTimer = undefined;
              scheduleSnapshot();
            }
            deps.sessions.write(id, m["data"]);
          } else if (m["type"] === "resize") {
            const cols = asNumber(m["cols"]);
            const rows = asNumber(m["rows"]);
            if (cols !== undefined && rows !== undefined) {
              deps.sessions.resize(id, cols, rows);
              if (snapshotMode) scheduleSnapshot();
            }
          }
        } catch (err: unknown) {
          // The session may have been killed between frames.
          if (!(err instanceof SessionError)) console.error(`[ws ${id}]`, err);
        }
      });

      const cleanup = (): void => {
        disposed = true;
        if (snapshotTimer) clearTimeout(snapshotTimer);
        detach?.();
        detach = null;
        deps.claims.unregister(clientId, evictable);
      };
      socket.on("close", cleanup);
      socket.on("error", cleanup);
    },
  );

  // --- follow-up delivery to Bridge sessions (own auth; see session-delivery.ts)
  await app.register(async (api) => registerSessionDelivery(api, deps.sessions, deps.hostConfig.token));
  if (deps.bridge) {
    const bridgeCfg = deps.hostConfig.bridge;
    registerBridgeProxy(app, {
      tokens: () => [deps.hostConfig.token, ...(bridgeCfg?.subscriberToken ? [bridgeCfg.subscriberToken] : [])],
      sessions: deps.sessions, env: () => deps.registry.env,
      adminToken: () => deps.hostConfig.token, ...(deps.keep && { keep: deps.keep }),
    });
  }

  // --- authenticated --------------------------------------------------------
  await app.register(async (api) => {
    api.addHook("onRequest", async (req, reply) => {
      const sessionRoute=req.routeOptions.url;
      if(taskStore && ((req.method==="POST" && sessionRoute==="/sessions") || (req.method==="DELETE" && sessionRoute==="/sessions/:id"))) {
        if (!tokenMatches(deps.hostConfig.token, bearerToken(req.headers.authorization))) {
          const error=authorizeIntake(req,reply,deps.hostConfig.taskIntakeKey);
          if(error)return error;
          req.intakeSession=true;
          if(req.method==="DELETE"){
            const source=req.headers["x-switchboard-source"];
            if(typeof source!=="string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(source))
              return reply.code(400).send({error:"Expected X-Switchboard-Source header"});
            req.taskSource=source;
          }
          return;
        }
      }
      if (!tokenMatches(deps.hostConfig.token, bearerToken(req.headers.authorization))) {
        return reply.code(401).send({ error: "unauthorized" });
      }
    });

    api.addHook("onSend", async(req,reply,payload)=>{
      if(req.intakeSession && req.method==="POST" && !req.newTask && typeof payload==="string"){
        const result=JSON.parse(payload);
        taskStore?.gate.record(req.taskSource ?? "",result.detail?.taskId ?? null,req.body,reply.statusCode,result,result.error);
      }
      return payload;
    });

    if (taskStore) {
      const op=taskStore.operator, config=launchConfig;
      api.post<{Body:{keys?:unknown}}>("/operator/session-origins",async(req,reply)=>{
        const keys=req.body?.keys;
        if(!Array.isArray(keys)||keys.length>256||!keys.every(k=>typeof k==="string"&&k.length<=200))return reply.code(400).send({error:"Invalid attempt keys"});
        return op.origins(keys);
      });
      api.get("/operator/task-routes",async()=>op.routes(config,deps.hostConfig.taskGate?.concurrency));
      api.put<{Params:{source:string};Body:{host?:unknown}}>("/operator/task-routes/:source",async(req,reply)=>{
        if(!op.select(config,req.params.source,req.body?.host))return reply.code(400).send({error:"Unknown application or unpermitted host"});
        return reply.code(204).send();
      });
      api.get<{Querystring:{before?:string;source?:string}}>("/operator/tasks",async(req,reply)=>{
        const before=Number(req.query.before??Number.MAX_SAFE_INTEGER);
        if(!Number.isSafeInteger(before)||before<1)return reply.code(400).send({error:"Invalid history cursor"});
        const rows=op.list(before,req.query.source);
        return {sources:op.sources(),tasks:rows.slice(0,50),next:rows.length>50?rows[49]!.cursor:null};
      });
      api.get<{Params:{id:string}}>("/operator/tasks/:id",async(req,reply)=>{
        const detail=op.detail(req.params.id);
        if(!detail)return reply.code(404).send({error:"Unknown task"});
        const {raw,...shown}=detail;
        return {...shown,execution:taskStore.execution(req.params.id,raw)};
      });
      const approvals = taskStore.mcp.approvals;
      api.get("/task-approvals", async () => approvals.list());
      api.put<{Params:{id:string},Body:{decision?:unknown}}>("/task-approvals/:id", async (req,reply) => {
        const decision=req.body?.decision;
        if(decision!=="approved" && decision!=="denied") return reply.code(400).send({error:"Expected approved or denied"});
        if(!approvals.decide(req.params.id,decision)) return reply.code(409).send({error:"Approval unavailable or already decided differently"});
        return {id:req.params.id,decision};
      });
    }
    const gate = taskStore?.gate;
    api.get("/task-gate", async () => ({ configured: !!gate, enabled: gate?.enabled() ?? false }));
    if (gate) {
      api.put<{ Body: { enabled: boolean } }>("/task-gate", async (req, reply) => {
        if (typeof req.body?.enabled !== "boolean") return reply.code(400).send({ error: "enabled must be boolean" });
        gate.setEnabled(req.body.enabled);
        return { configured: true, enabled: gate.enabled() };
      });
      api.get("/task-gate/requests", async () => gate.list());
      api.get<{ Params: { id: string } }>("/task-gate/requests/:id", async (req, reply) =>
        gate.detail(Number(req.params.id)) ?? reply.code(404).send({ error: "unknown request" }));
    }

    api.get<{Params:{attempt:string}}>("/managed-exits/:attempt",async(req,reply)=>deps.exits?.exit(req.params.attempt)??reply.code(404).send({error:"No confirmed exit"}));
    api.get("/sessions", async (): Promise<PublicSession[]> => deps.sessions.list().map(publicSession));

    // Conversations with at least one turn that no running session shows. Reopen one with resume.
    api.get("/saved-sessions", async () => deps.sessions.savedSessions());

    api.post<{ Body: CreateSessionBody }>("/sessions", async (req, reply) => {
      if(req.intakeSession && taskStore) return submission(req,reply,taskStore);
      const body = req.body ?? {};
      if (body.requiredBackend !== undefined && body.requiredBackend !== (deps.hostConfig.sessionBackend ?? "direct"))
        throw new SessionError("Required session backend is unavailable", 409);
      const agent = asString(body.agent);
      const cwd = asString(body.cwd);
      if (!agent) throw new SessionError("agent is required", 400);
      if (!cwd) throw new SessionError("cwd is required", 400);

      // Optional idempotency: the same key returns the same session instead of a second
      // spawn, including a durable intent recovered after a daemon restart. 200 = reused.
      const idempotencyKey = asString(body.idempotencyKey);
      const existing = idempotencyKey ? deps.sessions.findByIdempotencyKey(idempotencyKey) : null;
      if (existing) {
        void reply.code(200);
        return publicSession(existing);
      }
      let resume: { conversationId: string } | undefined;
      if (body.resume !== undefined) {
        if (!object(body.resume) || typeof body.resume.conversationId !== "string")
          throw new SessionError("resume must be { conversationId }", 400);
        resume = { conversationId: body.resume.conversationId };
        // Reconnect rather than relaunch: a PTY already showing it is returned (200).
        const live = deps.sessions.liveConversation(agent, resume.conversationId);
        if (live) {
          void reply.code(200);
          return publicSession(live);
        }
      }
      if (body.initialPrompt !== undefined) throw new SessionError("Send the first prompt as a delivery (POST /sessions/:id/deliveries)", 400);
      if (body.taskMcp !== undefined && deps.hostConfig.sessionBackend !== "tmux") throw new SessionError("Task launches need the tmux backend", 400);
      if(body.taskMcp!==undefined) {
        const binding=body.taskMcp;
        if(!object(binding) || (binding.delivery!==undefined && !isDeliveryAdapter(binding.delivery)) || typeof binding.token!=="string" || !/^[A-Za-z0-9_-]{40,64}$/.test(binding.token)
          || !Array.isArray(binding.servers) || !binding.servers.every(s=>object(s)&&toolName(s.name)&&typeof s.url==="string"&&/^https?:\/\//.test(s.url))
          || (binding.tools!==undefined && !(Array.isArray(binding.tools)&&binding.tools.every(toolName)))
          || (binding.model!==undefined && (typeof binding.model!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,255}$/.test(binding.model))))
          throw new SessionError("Invalid managed MCP binding",400);
        if(typeof body.managedRoot!=="string")throw new SessionError("Missing managed workspace",400);
        let relative;
        try { relative=path.relative(fs.realpathSync(body.managedRoot),fs.realpathSync(cwd)); }
        catch {throw new SessionError("Managed workspace unavailable",400);}
        if(relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative))throw new SessionError("Workspace outside configured root",403);
      }
      const managed=body.managed;
      if(managed!==undefined && (!body.taskMcp || !idempotencyKey || !object(managed)
        || typeof managed.source!=="string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(managed.source)
        || typeof managed.taskId!=="string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(managed.taskId)
        || (managed.kind!=="permanent" && managed.kind!=="temporary"))) throw new SessionError("Invalid managed session identity",400);
      if (body.sandbox !== undefined && (typeof body.sandbox !== "string" || !managed)) throw new SessionError("Only a managed task takes a sandbox", 400);
      const session = await deps.sessions.createSession({
        sandbox: body.sandbox,
        managed:managed===undefined?undefined:{source:managed.source as string,taskId:managed.taskId as string,kind:managed.kind as "temporary"|"permanent"},
        taskMcp:body.taskMcp as Binding|undefined,
        agent,
        cwd,
        cols: asNumber(body.cols),
        rows: asNumber(body.rows),
        extraArgs: asStringArray(body.extraArgs),
        label: asString(body.label),
        idempotencyKey,
        resume,
      });
      void reply.code(201);
      return publicSession(session);
    });

    api.get<{ Params: IdParams }>("/sessions/:id", async (req): Promise<PublicSession> => {
      const session = deps.sessions.get(req.params.id);
      if (!session) throw new SessionError(`unknown session: ${req.params.id}`, 404);
      return publicSession(session);
    });

    api.put<{ Params: IdParams }>("/sessions/:id/title", async (req, reply) => {
      if (!object(req.body)) throw new SessionError("Expected a title", 400);
      const title = req.body.title;
      if (title !== null && (typeof title !== "string" || title.length > 256 || /[\x00-\x1f\x7f]/.test(title)))
        throw new SessionError("Use a single-line title of up to 256 characters, or null to clear it", 400);
      deps.sessions.setCustomTitle(req.params.id, title?.trim() || null);
      return reply.code(204).send();
    });

    // The agent's own request for the operator, sent by Relay. Separate from the harness's
    // `attention`, which its binding reports and clears.
    api.put<{ Params: IdParams }>("/sessions/:id/attention-request", async (req, reply) => {
      const body = object(req.body) ? req.body : {};
      const { id, reason, since } = body;
      if (typeof id !== "string" || !id || id.length > 128) throw new SessionError("id must be 1-128 characters", 400);
      if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw new SessionError("reason must be 1-2000 characters", 400);
      if (typeof since !== "number" || !Number.isFinite(since)) throw new SessionError("since must be epoch milliseconds", 400);
      deps.sessions.setAttentionRequest(req.params.id, { id, reason, since });
      return reply.code(204).send();
    });
    api.delete<{ Params: IdParams }>("/sessions/:id/attention-request", async (req, reply) => {
      deps.sessions.setAttentionRequest(req.params.id, null);
      return reply.code(204).send();
    });
    api.post<{ Params: IdParams }>("/sessions/:id/attention-request/dismiss", async (req, reply) => {
      const id = object(req.body) ? req.body.id : undefined;
      if (typeof id !== "string") throw new SessionError("Expected the id of the request to dismiss", 400);
      deps.sessions.dismissAttentionRequest(req.params.id, id);
      return reply.code(204).send();
    });

    // An image pasted in the browser. Answers the path of the saved file, which the client pastes.
    api.addContentTypeParser(/^image\//, { parseAs: "buffer", bodyLimit: MAX_IMAGE_BYTES }, (_req, body, done) => done(null, body));
    api.post<{ Params: IdParams }>("/sessions/:id/images", { bodyLimit: MAX_IMAGE_BYTES }, async (req, reply) => {
      if (!deps.sessions.get(req.params.id)) throw new SessionError(`unknown session: ${req.params.id}`, 404);
      const saved = Buffer.isBuffer(req.body) ? await savePastedImage(path.join(configDir(), "pasted-images"), req.body) : null;
      if (!saved) throw new SessionError("Expected a PNG, JPEG, GIF or WebP image", 415);
      return reply.code(201).send({ path: saved });
    });

    api.delete<{ Params: IdParams }>("/sessions/:id", async (req, reply) => {
      // Throws synchronously for an unknown id (404). Otherwise answer straight away
      // and let SIGTERM -> SIGKILL play out in the background.
      if(req.taskSource && taskStore) {
        if(!taskStore.stop(req.taskSource,req.params.id)) return reply.code(404).send({error:"unknown task"});
        return reply.code(204).send();
      }
      const terminated = deps.sessions.kill(req.params.id);
      terminated.catch((err: unknown) => console.error(`[session ${req.params.id}]`, err));
      return reply.code(204).send();
    });

    api.post<{ Body: ClaimBody }>("/control/claim", async (req) => {
      const body = req.body ?? {};
      const clientId = asString(body.clientId);
      if (!clientId) throw new SessionError("clientId is required", 400);
      const clientLabel = asString(body.clientLabel) ?? "a client";

      const result = deps.claims.claim(clientId, clientLabel);
      if (result.evicted) {
        console.log(`[claim] ${clientLabel} took over from ${result.evicted.clientLabel}`);
      }
      return result;
    });

    api.get("/workspaces", async (): Promise<string[]> =>
      scanWorkspaces(deps.hostConfig.workspaceRoots),
    );

    const agentsResponse = (): AgentsConfigResponse => ({
      ...deps.registry.config,
      availability: deps.registry.availability,
    });

    api.get("/config/agents", async (): Promise<AgentsConfigResponse> => agentsResponse());

    api.put<{ Body: unknown; Querystring: ForceQuery }>("/config/agents", async (req, reply) => {
      const parsed = parseAgentsPayload(req.body);
      if (!parsed.ok) throw new SessionError(parsed.error, 400);

      const stored = deps.registry.config.updatedAt;
      if (parsed.value.updatedAt < stored && req.query.force !== "1") {
        return reply.code(409).send({
          error: "stored config is newer",
          storedUpdatedAt: stored,
          submittedUpdatedAt: parsed.value.updatedAt,
        });
      }

      // Written verbatim, including updatedAt: a synced map must be byte-identical
      // across the fleet, so the daemon must not restamp it. The client stamps a
      // fresh updatedAt when a human edits the map; a payload arriving
      // without one is treated as such an edit and stamped here.
      deps.registry.replace(parsed.value);
      console.log(`[config] agents.json updated (${Object.keys(parsed.value.agents).length} agents), reloaded in place`);
      return agentsResponse();
    });

    // Process bookkeeping (not session history): pids this daemon spawned that
    // outlived a previous, unclean shutdown.
    api.get("/orphans", async () => deps.ledger.orphans);

    api.post<{ Body: KillOrphansBody }>("/orphans/kill", async (req) => {
      const body = req.body ?? {};
      return await deps.ledger.killOrphans(asStringArray(body.ids), body.force === true);
    });
  });

  return app;
}

/**
 * A session as the HTTP API shows it. The binding socket and state directory are local paths for
 * this daemon (and, through the Bridge registry, local subscribers), so they stay off the wire
 * just as /bridge/sessions leaves them out.
 */
type PublicSession = Omit<Session, "bridge"> & { bridge?: { adapter: string; generation: number } };

function publicSession(session: Session): PublicSession {
  if (!session.bridge) return session;
  const { adapter, generation } = session.bridge;
  return { ...session, bridge: { adapter, generation } };
}
