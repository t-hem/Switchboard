import type { FastifyInstance, FastifyReply } from "fastify";
import { bearerToken, tokenMatches } from "./auth.js";

/**
 * Follow-up delivery to a running PTY: POST /sessions/:id/deliveries queues content with the
 * session's Harness Bridge binding, which delivers it when the harness can take a turn and
 * reports the receipt. A session no adapter delivers to answers 409.
 */
export type SessionReceipt = {
  id: string;
  session: string;
  mode: "active" | "immediate";
  state: "queued" | "uncertain" | "delivered" | "failed";
  reason: string | null;
  created: number;
};

export class SessionDeliveryError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

/** As long as the largest task request (tasks/intake.ts): a task's prompt arrives as a delivery. */
export const MAX_CONTENT = 65536;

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

export interface BridgeDelivery {
  /** null when the session is not a running Bridge session. */
  bridgeDeliver(id: string, body: { content: string; idempotencyKey: string; mode: SessionReceipt["mode"]; interrupt?: boolean }): Promise<SessionReceipt> | null;
  bridgeReceipt(id: string, delivery: string): Promise<SessionReceipt | undefined> | null;
}

/** Both routes take the host token. Register inside their own plugin: the hook covers them alone. */
export function registerSessionDelivery(api: FastifyInstance, sessions: BridgeDelivery, hostToken: string): void {
  api.addHook("onRequest", async (req, reply) => {
    if (tokenMatches(hostToken, bearerToken(req.headers.authorization))) return;
    return reply.code(401).send({ error: "unauthorized" });
  });
  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof SessionDeliveryError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };
  type Id = { id: string };
  api.post<{ Params: Id }>("/sessions/:id/deliveries", { bodyLimit: 8 * MAX_CONTENT }, async (req, reply) => {
    try {
      const bridged = sessions.bridgeDeliver(req.params.id, parseDelivery(req.body));
      if (!bridged) throw new SessionDeliveryError("Session has no supported chat delivery adapter", 409);
      return reply.code(202).send(await bridged);
    } catch (err) { return fail(reply, err); }
  });
  api.get<{ Params: Id & { delivery: string } }>("/sessions/:id/deliveries/:delivery", async (req, reply) => {
    try {
      const receipt = await sessions.bridgeReceipt(req.params.id, req.params.delivery);
      return receipt ?? reply.code(404).send({ error: "Unknown delivery" });
    } catch (err) { return fail(reply, err); }
  });
}
