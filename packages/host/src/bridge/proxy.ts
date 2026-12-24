// Remote access to session bindings (Harness Bridge S5). A binding's socket is reachable only by
// its own user; remote consumers (Relay) get the same JSONL frames over an authenticated
// WebSocket here, always in the subscriber role. The binding enforces what a subscriber may do,
// and a peer-credential `whoami` correctly fails because the peer is this daemon.
import net from "node:net";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { listRecords, registryDir } from "harness-bridge/binding";
import { LineSplitter, MAX_FRAME_BYTES } from "harness-bridge";
import { bearerToken, tokenMatches } from "../auth.js";
import { KeepInputError, parseKeep } from "../persistence.js";
import type { Session } from "../types.js";

export interface BridgeTarget {
  id: string;
  /** switchboard: an interactive session this daemon launched. self: a harness started directly with its adapter's plugin. */
  source: "switchboard" | "self";
  adapter: string;
  agent?: string;
  label?: string;
  cwd?: string;
  conversationId?: string;
  title?: string;
}

export interface ProxyDeps {
  /** The host token alone, for routes that launch sessions. */
  adminToken?: () => string;
  keep?: import("../persistence.js").KeepActive;
  /** Tokens accepted here: host.json bridge.subscriberToken and the host token. */
  tokens: () => string[];
  sessions: { list(): Session[]; kill?(id: string): Promise<void> };
  env: () => NodeJS.ProcessEnv;
}

function allowed(deps: ProxyDeps, req: FastifyRequest): boolean {
  const query = req.query as { token?: unknown };
  const offered = bearerToken(req.headers.authorization) ?? (typeof query.token === "string" ? query.token : undefined);
  if (!offered) return false;
  return deps.tokens().some((t) => tokenMatches(t, offered));
}

/** Interactive Switchboard sessions first, then self-hosted bindings of live harnesses. */
export function bridgeTargets(deps: ProxyDeps): (BridgeTarget & { socket: string })[] {
  const out: (BridgeTarget & { socket: string })[] = [];
  for (const s of deps.sessions.list()) {
    if (s.status !== "running" || s.managed || !s.bridge) continue;
    out.push({ id: s.id, source: "switchboard", adapter: s.bridge.adapter, agent: s.agent, label: s.label, cwd: s.cwd,
      socket: s.bridge.socket, ...(s.conversation?.id && { conversationId: s.conversation.id }), ...(s.titles?.harness && { title: s.titles.harness }) });
  }
  let records: ReturnType<typeof listRecords> = [];
  try { records = listRecords(registryDir(deps.env())); } catch { /* no registry yet */ }
  for (const r of records)
    if (r.launchedBy === "self" && !out.some((t) => t.id === r.session.id))
      out.push({ id: r.session.id, source: "self", adapter: r.adapterId, socket: r.socket });
  return out;
}

export function registerBridgeProxy(app: FastifyInstance, deps: ProxyDeps): void {
  const guard = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!allowed(deps, req)) return reply.code(401).send({ error: "unauthorized" });
  };

  const keep = deps.keep;
  if (keep) {
    const admin = async (req: FastifyRequest, reply: FastifyReply) => {
      const offered = bearerToken(req.headers.authorization);
      if (!offered || !deps.adminToken || !tokenMatches(deps.adminToken(), offered)) return reply.code(401).send({ error: "unauthorized" });
    };
    app.get("/bridge/persistence", { onRequest: guard }, async () => keep.list());
    app.put<{ Params: { conversationId: string } }>("/bridge/persistence/:conversationId", { onRequest: admin }, async (req, reply) => {
      try { return keep.put(parseKeep(req.params.conversationId, req.body)); }
      catch (e) { if (e instanceof KeepInputError) return reply.code(400).send({ error: e.message }); throw e; }
    });
    // Host token only: it ends sessions.
    app.post("/bridge/persistence/restart", { onRequest: admin }, async (_req, reply) => {
      const kill = deps.sessions.kill?.bind(deps.sessions);
      if (!kill) return reply.code(501).send({ error: "this host cannot end sessions" });
      return keep.restart(kill);
    });
    app.delete<{ Params: { conversationId: string } }>("/bridge/persistence/:conversationId", { onRequest: admin }, async (req, reply) =>
      keep.delete(req.params.conversationId) ? reply.code(204).send() : reply.code(404).send({ error: "not kept active" }));
  }

  app.get("/bridge/sessions", { onRequest: guard }, async () =>
    bridgeTargets(deps).map(({ socket: _socket, ...t }) => t));

  app.get<{ Params: { id: string } }>("/bridge/sessions/:id", {
    websocket: true,
    onRequest: async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      if (!allowed(deps, req)) return reply.code(401).send({ error: "unauthorized" });
      if (!bridgeTargets(deps).some((t) => t.id === req.params.id)) return reply.code(404).send({ error: "no such Bridge session" });
    },
  }, (ws, req) => {
    const target = bridgeTargets(deps).find((t) => t.id === req.params.id);
    if (!target) { ws.close(4004, "no such Bridge session"); return; }
    const sock = net.connect(target.socket);
    const lines = new LineSplitter();
    let hello = false;
    let closed = false;
    const close = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      sock.destroy();
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reason);
    };
    sock.on("data", (chunk: Buffer) => {
      try { lines.push(chunk, (line) => { if (ws.readyState === ws.OPEN) ws.send(line); }); }
      catch { close(1011, "oversized frame from binding"); }
    });
    sock.on("error", () => close(1011, "binding unavailable"));
    sock.on("close", () => close(1000, "binding closed"));
    ws.on("close", () => close(1000, "client closed"));
    ws.on("message", (data: Buffer, isBinary: boolean) => {
      // Each message is exactly one frame. Re-encoding it removes any embedded line breaks, so a
      // client cannot smuggle a second frame past the role check below.
      let frame: unknown;
      try {
        if (isBinary || data.length > MAX_FRAME_BYTES) throw Error();
        frame = JSON.parse(data.toString("utf8"));
      } catch { close(1007, "expected one JSON frame per text message"); return; }
      if (!frame || typeof frame !== "object" || Array.isArray(frame)) { close(1007, "expected a JSON object"); return; }
      const f = frame as { op?: unknown; args?: { role?: unknown } };
      if (f.op === "hello") {
        if (f.args?.role !== "subscriber") { close(4003, "remote connections are subscribers"); return; }
        hello = true;
      } else if (!hello) { close(4003, "send hello first"); return; }
      sock.write(JSON.stringify(frame) + "\n");
    });
  });
}
