import type { FastifyInstance } from "fastify";
import { bearerToken, tokenMatches } from "../auth.js";

export type TaskRequest = {
  version: 1;
  instructions: string;
  context?: Record<string, unknown>;
  deduplication_key?: string;
};

export interface TaskRepository {
  submit(source: string, request: TaskRequest): string;
  lookup(source: string, id: string): unknown;
}

function isTask(body: unknown): body is TaskRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const fields = body as Record<string, unknown>;
  return Object.keys(fields).every(key => ["version", "instructions", "context", "deduplication_key"].includes(key))
    && fields.version === 1
    && typeof fields.instructions === "string" && fields.instructions.trim().length > 0
    && (fields.context === undefined || (fields.context !== null && typeof fields.context === "object" && !Array.isArray(fields.context)))
    && (fields.deduplication_key === undefined || (typeof fields.deduplication_key === "string"
      && fields.deduplication_key.trim().length > 0 && fields.deduplication_key.length <= 256));
}

export function registerTaskIntake(app: FastifyInstance, applications: Record<string, string>, store: TaskRepository) {
  const credentials = Object.entries(applications);
  return app.register(async api => {
    api.decorateRequest("taskSource", "");
    api.addHook("onRequest", async (req, reply) => {
      const token = bearerToken(req.headers.authorization);
      const caller = credentials.find(([, expected]) => tokenMatches(expected, token));
      if (!caller) return reply.code(401).send({ error: "unauthorized" });
      req.taskSource = caller[0];
    });
    api.post("/tasks", { bodyLimit: 65536 }, async (req, reply) => {
      if (!isTask(req.body)) return reply.code(400).send({ error: "invalid v1 task envelope" });
      const id = store.submit(req.taskSource, req.body);
      return reply.code(202).send({ id });
    });
    api.get<{ Params: { id: string } }>("/tasks/:id", async (req, reply) => {
      const task = store.lookup(req.taskSource, req.params.id);
      return task ?? reply.code(404).send({ error: "unknown task" });
    });
  });
}

declare module "fastify" {
  interface FastifyRequest { taskSource: string }
}
