import type {Deliveries} from "./deliveries.js";
import type {TaskLaunch} from "./routing.js";
import { parseLaunchRequest, type LaunchRequest } from "./launch-request.js";
import type { FastifyInstance } from "fastify";
import type { LaunchGate } from "./gate.js";
import { bearerToken, tokenMatches } from "../auth.js";

export type TaskRequest = {
  version: 1;
  launch?: Omit<LaunchRequest,"prompt"|"idempotencyKey">;
  instructions: string;
  execution?: { profile?: string; host?: string; workspace?: string };
  context?: Record<string, unknown>;
  deduplication_key?: string;
};

export interface TaskRepository {
  accept(source: string, request: TaskRequest): { id: string; created: boolean };
  gate?: LaunchGate;
  deliveries?: Deliveries;
  receipt?(source:string,key:string):unknown;
  lookup(source: string, id: string): unknown;
}

function isTask(body: unknown): body is TaskRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const fields = body as Record<string, unknown>;
  if (fields.execution !== undefined) {
    if (!fields.execution || typeof fields.execution !== "object" || Array.isArray(fields.execution)) return false;
    if (!Object.entries(fields.execution).every(([key, value]) => ["host", "workspace", "profile"].includes(key)
      && typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value))) return false;
  }
  return Object.keys(fields).every(key => ["version", "instructions", "context", "deduplication_key", "execution"].includes(key))
    && fields.version === 1
    && typeof fields.instructions === "string" && fields.instructions.trim().length > 0
    && (fields.context === undefined || (fields.context !== null && typeof fields.context === "object" && !Array.isArray(fields.context)))
    && (fields.deduplication_key === undefined || (typeof fields.deduplication_key === "string"
      && fields.deduplication_key.trim().length > 0 && fields.deduplication_key.length <= 256));
}

function validGenericSource(source: unknown, applications: Record<string, string>): source is string {
  return typeof source === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(source) &&
    !Object.hasOwn(applications, source) && !Object.hasOwn(Object.prototype, source);
}

export function registerTaskIntake(app: FastifyInstance, applications: Record<string, string>, store: TaskRepository, config?:TaskLaunch, generic?: { key?: string }) {
  const credentials = Object.entries(applications);
  return app.register(async api => {
    api.decorateRequest("taskSource", "");
    api.addHook("onRequest", async (req, reply) => {
      const token = bearerToken(req.headers.authorization);
      const caller = credentials.find(([, expected]) => tokenMatches(expected, token));
      if (caller) { req.taskSource = caller[0]; return; }
      const peer = req.raw.socket.remoteAddress;
      const local = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
      const direct = !["origin","sec-fetch-site","forwarded","x-forwarded-for","x-real-ip"].some(h => h in req.headers);
      const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? "");
      const keyless = !req.headers.authorization && local && localHost && direct;
      if (!generic || !(keyless || (generic.key && tokenMatches(generic.key, token))))
        return reply.code(401).send({ error: "unauthorized" });
      const source = req.headers["x-switchboard-source"] ?? "external";
      if (!validGenericSource(source, applications))
        return reply.code(400).send({ error: "Invalid or reserved application source" });
      req.genericCaller = true;
      req.taskSource = source;
    });
    api.addHook("onSend", async (req, reply, payload) => {
      if (req.routeOptions.url !== "/tasks" || req.method !== "POST" || !store.gate || typeof payload !== "string") return payload;
      const result = JSON.parse(payload);
      const source = req.taskSource;
      const status = reply.statusCode;
      const reason = status === 202 ? (req.newTask ? "Received" : "Duplicate request; existing task reused")
        : result.message ?? result.error ?? ("HTTP " + status);
      if (!req.newTask || status !== 202) store.gate.record(source, result.id ?? null, source ? req.body : null, status, result, reason);
      return payload;
    });
    const deliveries=store.deliveries;
    if(deliveries){
      const route="/tasks/:task/sessions/:session/deliveries";
      api.post<{Params:{task:string;session:string}}>(route,{bodyLimit:65536},async(req,reply)=>{
        const delivery=deliveries.enqueue(req.taskSource,req.params,req.body,config);
        return reply.code(202).send(delivery);
      });
      api.get<{Params:{task:string;session:string;id:string}}>(route+"/:id",async(req,reply)=>
        deliveries.lookup(req.taskSource,req.params,req.params.id)??reply.code(404).send({error:"Unknown delivery"}));
    }
    api.post("/tasks", { bodyLimit: 65536 }, async (req, reply) => {
      let body = req.body;
      if (req.genericCaller && body && typeof body === "object" && "source" in body) {
        const { source, ...envelope } = body;
        if (!validGenericSource(source, applications) ||
            (req.headers["x-switchboard-source"] !== undefined && req.taskSource !== source))
          return reply.code(400).send({ error: "Invalid, conflicting or reserved application source" });
        req.taskSource = source;
        body = envelope;
      }
      const request = isTask(body) ? body : parseLaunchRequest(body);
      if (!request) return reply.code(400).send({ error: "invalid v1 task envelope" });
      const { id, created } = store.accept(req.taskSource, request);
      req.newTask = created;
      return reply.code(202).send({ id });
    });
    if(store.receipt) api.get<{Params:{key:string}}>("/task-receipts/:key",async(req,reply)=>
      store.receipt!(req.taskSource,req.params.key)??reply.code(404).send({error:"Unknown submission"}));
    api.get<{ Params: { id: string } }>("/tasks/:id", async (req, reply) => {
      const task = store.lookup(req.taskSource, req.params.id);
      return task ?? reply.code(404).send({ error: "unknown task" });
    });
  });
}

declare module "fastify" {
  interface FastifyRequest { taskSource: string; genericCaller?: boolean; newTask?: boolean }
}
