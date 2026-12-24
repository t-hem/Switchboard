import { createHmac, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { bearerToken, tokenMatches } from "./auth.js";

/**
 * Follow-up delivery to an operator-launched PTY (one not created through the task API).
 *
 * Each such PTY with a verified Codex or Vibe adapter gets a token in its environment that is
 * valid for that PTY alone. Processes inside it, such as a harness plugin, use the token to
 * queue a prompt for their own conversation, and the PTY's adapter uses it to claim and
 * acknowledge them. The token is derived from the host token, so it survives a daemon restart
 * with tmux PTYs still running, and it reveals nothing about the host token.
 *
 * Queues live in memory: a delivery is only meaningful while its PTY runs, and a restart fails
 * nothing silently, because callers poll receipts and fall back to their own inbox.
 */
export type SessionReceipt = {
  id: string;
  session: string;
  mode: "active" | "immediate";
  state: "queued" | "uncertain" | "delivered" | "failed";
  reason: string | null;
  created: number;
};
type Entry = SessionReceipt & { key: string; content: string; receipt: string | null };

const MAX_CONTENT = 32768;
const MAX_QUEUED = 64;
const KEEP_FINISHED_MS = 60 * 60_000;

export class SessionDeliveryError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

export class SessionDeliveries {
  readonly #entries = new Map<string, Entry[]>();

  constructor(private readonly secret: string) {}

  /** The credential handed to one PTY. */
  token(session: string): string {
    return createHmac("sha256", this.secret).update("session-delivery:" + session).digest("base64url");
  }

  matches(session: string, provided: string | null | undefined): boolean {
    return tokenMatches(this.token(session), provided);
  }

  /** Queue content for the PTY. `open` says whether it is running with a delivery adapter. */
  enqueue(session: string, body: unknown, open: boolean): SessionReceipt {
    const b = parseDelivery(body);
    const mode = b.mode;
    const list = this.#list(session);
    const prior = list.find((e) => e.key === b.idempotencyKey);
    if (prior) {
      if (prior.content !== b.content || prior.mode !== mode) throw new SessionDeliveryError("Delivery key conflict", 409);
      return view(prior);
    }
    if (list.filter((e) => e.state === "queued").length >= MAX_QUEUED)
      throw new SessionDeliveryError("Too many queued deliveries for this session", 429);
    const entry: Entry = {
      id: randomUUID(), session, mode, key: b.idempotencyKey, content: b.content, receipt: null,
      state: open ? "queued" : "failed", reason: open ? null : "Session has no supported chat delivery adapter",
      created: Date.now(),
    };
    list.push(entry);
    return view(entry);
  }

  lookup(session: string, id: string): SessionReceipt | undefined {
    const entry = this.#entries.get(session)?.find((e) => e.id === id);
    return entry && view(entry);
  }

  /** The adapter takes the next queued delivery when its harness is ready for a turn. */
  claim(session: string, idle: boolean): { id: string; content: string; interrupt: false; receipt: string } | undefined {
    if (!idle) return undefined;
    const list = this.#entries.get(session) ?? [];
    const next = list.filter((e) => e.state === "queued").sort((a, b) => rank(a) - rank(b))[0];
    if (!next) return undefined;
    next.state = "uncertain";
    next.reason = "Awaiting harness acknowledgement";
    next.receipt = randomUUID();
    return { id: next.id, content: next.content, interrupt: false, receipt: next.receipt };
  }

  ack(session: string, id: unknown, receipt: unknown, outcome: unknown): void {
    if (typeof id !== "string" || typeof receipt !== "string" || !["delivered", "deferred", "failed"].includes(String(outcome)))
      throw new SessionDeliveryError("Invalid acknowledgement", 400);
    const entry = this.#entries.get(session)?.find((e) => e.id === id && e.receipt === receipt);
    if (!entry) throw new SessionDeliveryError("Stale receipt", 409);
    if (entry.state !== "uncertain") return;
    if (outcome === "delivered") { entry.state = "delivered"; entry.reason = null; }
    else if (outcome === "deferred") { entry.state = "queued"; entry.reason = null; entry.receipt = null; }
    else { entry.state = "failed"; entry.reason = "Harness rejected the delivery"; }
  }

  /** The PTY exited or its adapter detached: nothing queued can arrive any more. */
  close(session: string, reason = "Session exited before delivery"): void {
    for (const e of this.#entries.get(session) ?? []) {
      if (e.state === "queued" || e.state === "uncertain") { e.state = "failed"; e.reason = reason; }
    }
  }

  #list(session: string): Entry[] {
    const now = Date.now();
    const list = (this.#entries.get(session) ?? []).filter(
      (e) => e.state === "queued" || e.state === "uncertain" || now - e.created < KEEP_FINISHED_MS,
    );
    this.#entries.set(session, list);
    return list;
  }
}

/** The body of POST /sessions/:id/deliveries, validated. */
export function parseDelivery(body: unknown): { content: string; idempotencyKey: string; mode: SessionReceipt["mode"]; interrupt?: boolean } {
  const b = body as Record<string, unknown> | null;
  if (
    !b || typeof b !== "object" || Array.isArray(b) ||
    Object.keys(b).some((k) => !["content", "mode", "idempotencyKey", "interrupt"].includes(k)) ||
    typeof b.content !== "string" || !b.content.trim() || b.content.length > MAX_CONTENT ||
    typeof b.idempotencyKey !== "string" || !b.idempotencyKey || b.idempotencyKey.length > 128 ||
    (b.mode !== undefined && b.mode !== "active" && b.mode !== "immediate") ||
    (b.interrupt !== undefined && typeof b.interrupt !== "boolean")
  )
    throw new SessionDeliveryError("Expected content, idempotencyKey, optional mode (active or immediate) and optional interrupt", 400);
  return { content: b.content, idempotencyKey: b.idempotencyKey, mode: (b.mode ?? "active") as SessionReceipt["mode"], ...(b.interrupt === true && { interrupt: true }) };
}

/** Sessions whose delivery goes through a Harness Bridge binding instead of this queue. */
export interface BridgeDelivery {
  /** null when the session is not a Bridge session that can deliver. */
  bridgeDeliver(id: string, body: { content: string; idempotencyKey: string; mode: SessionReceipt["mode"]; interrupt?: boolean }): Promise<SessionReceipt> | null;
  bridgeReceipt(id: string, delivery: string): Promise<SessionReceipt | undefined> | null;
}

const rank = (e: Entry) => (e.mode === "immediate" ? 0 : 1);
const view = ({ id, session, mode, state, reason, created }: Entry): SessionReceipt =>
  ({ id, session, mode, state, reason, created });

/**
 * POST /sessions/:id/deliveries and GET /sessions/:id/deliveries/:delivery take the host token
 * or the PTY's own token; POST /sessions/:id/delivery/(claim|ack|retire), used by the PTY's
 * adapter, takes only the PTY's token. Register inside its own plugin: the hook covers these
 * routes alone.
 */
export function registerSessionDelivery(
  api: FastifyInstance,
  sessions: { deliveries: SessionDeliveries; acceptsDelivery(id: string): boolean } & Partial<BridgeDelivery>,
  hostToken: string,
): void {
  const deliveries = sessions.deliveries;
  api.addHook("onRequest", async (req, reply) => {
    const id = (req.params as { id?: string }).id ?? "";
    const token = bearerToken(req.headers.authorization);
    const adapter = req.routeOptions.url === "/sessions/:id/delivery/:operation";
    if (deliveries.matches(id, token) || (!adapter && tokenMatches(hostToken, token))) return;
    return reply.code(401).send({ error: "unauthorized" });
  });
  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof SessionDeliveryError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };
  type Id = { id: string };
  api.post<{ Params: Id }>("/sessions/:id/deliveries", { bodyLimit: 65536 }, async (req, reply) => {
    try {
      const bridged = sessions.bridgeDeliver?.(req.params.id, parseDelivery(req.body));
      if (bridged) return reply.code(202).send(await bridged);
      return reply.code(202).send(deliveries.enqueue(req.params.id, req.body, sessions.acceptsDelivery(req.params.id)));
    } catch (err) { return fail(reply, err); }
  });
  api.get<{ Params: Id & { delivery: string } }>("/sessions/:id/deliveries/:delivery", async (req, reply) => {
    try {
      const bridged = sessions.bridgeReceipt?.(req.params.id, req.params.delivery);
      const receipt = bridged ? await bridged : deliveries.lookup(req.params.id, req.params.delivery);
      return receipt ?? reply.code(404).send({ error: "Unknown delivery" });
    } catch (err) { return fail(reply, err); }
  });
  api.post<{ Params: Id & { operation: string } }>("/sessions/:id/delivery/:operation", { bodyLimit: 2048 },
    async (req, reply) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      try {
        switch (req.params.operation) {
          case "claim": {
            const item = sessions.acceptsDelivery(req.params.id) ? deliveries.claim(req.params.id, body.idle === true) : undefined;
            return item ?? reply.code(204).send();
          }
          case "ack":
            deliveries.ack(req.params.id, body.id, body.receipt, body.outcome);
            return reply.code(204).send();
          case "retire":
            deliveries.close(req.params.id, "Harness chat detached");
            return reply.code(204).send();
          default:
            return reply.code(404).send({ error: "Unknown operation" });
        }
      } catch (err) { return fail(reply, err); }
    });
}
