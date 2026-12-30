import { MAX_CONTENT } from "../session-delivery.js";
import type {Deliveries} from "./deliveries.js";
import type {TaskLaunch} from "./routing.js";
import { object, parseLaunchRequest, validExternalId, type LaunchRequest } from "./launch-request.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { LaunchGate } from "./gate.js";
import { bearerToken, tokenMatches } from "../auth.js";

export type TaskRequest = {
  version: 1;
  id?: string;
  launch?: Omit<LaunchRequest,"prompt"|"idempotencyKey"|"id">;
  instructions: string;
  execution?: { profile?: string; host?: string; workspace?: string };
  context?: Record<string, unknown>;
  deduplication_key?: string;
};

export type DuplicateDetail = { taskId: string; externalId: string | null; sessionId: string | null };
export class TaskConflict extends Error {
  readonly statusCode = 409;
  constructor(message: string, readonly detail: DuplicateDetail) { super(message); }
}
export interface TaskRepository {
  accept(source: string, request: TaskRequest): { id: string; created: true } | { id: string; created: false; detail: DuplicateDetail };
  finishLaunch(source:string,id:string):Promise<{status:number;body:Record<string,unknown>}>;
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
  return Object.keys(fields).every(key => ["id", "version", "instructions", "context", "deduplication_key", "execution"].includes(key))
    && (fields.id === undefined || validExternalId(fields.id))
    && fields.version === 1
    && typeof fields.instructions === "string" && fields.instructions.trim().length > 0
    && (fields.context === undefined || (fields.context !== null && typeof fields.context === "object" && !Array.isArray(fields.context)))
    && (fields.deduplication_key === undefined || (typeof fields.deduplication_key === "string"
      && fields.deduplication_key.trim().length > 0 && fields.deduplication_key.length <= 256));
}

function validSource(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value) &&
    !Object.hasOwn(Object.prototype, value);
}
export function authorizeIntake(req: FastifyRequest, reply: FastifyReply, key?: string) {
  if (!req.headers.authorization)
    return reply.code(400).send({error:"Missing required header: Authorization", missing:["Authorization"]});
  if (!key || !tokenMatches(key, bearerToken(req.headers.authorization)))
    return reply.code(401).send({error:"Invalid task intake bearer credential"});
}
export async function submission(req: FastifyRequest, reply: FastifyReply, store: TaskRepository) {
  const fields = object(req.body) ? req.body : {};
  const {source, harness, model, ...rest} = fields;
  if (validSource(source)) req.taskSource = source;
  const missing = ["source","harness","model"].filter(k => fields[k] == null ||
    (typeof fields[k] === "string" && !(fields[k] as string).trim()));
  if (missing.length) return reply.code(400).send({error:"Missing required fields: "+missing.join(", "),missing});
  if (!validSource(source) || (req.headers["x-switchboard-source"] !== undefined && req.headers["x-switchboard-source"] !== source))
    return reply.code(400).send({error:"Invalid or conflicting source"});
  let request: TaskRequest | undefined;
  if (isTask(rest)) {
    const normalized = parseLaunchRequest({harness,model,prompt:JSON.stringify({instructions:rest.instructions,context:rest.context ?? {}})});
    if (normalized) request = {...rest, instructions:normalized.instructions, launch:normalized.launch};
  } else request = parseLaunchRequest({...rest,harness,model});
  if (!request) return reply.code(400).send({error:"Invalid task envelope: check field names, types and values"});
  // POST /sessions takes larger bodies than POST /tasks: refuse here what the session would refuse later.
  if (request.instructions.length > MAX_CONTENT) return reply.code(400).send({error:`The prompt is longer than ${MAX_CONTENT} characters`});
  try {
    const result = store.accept(source,request);
    if (!result.created) return reply.code(409).send({error:"Duplicate task",detail:result.detail});
    req.newTask = true;
    const launch = await store.finishLaunch(source,result.id);
    if (launch.status === 429 && typeof launch.body.retryAfterSeconds === "number")
      reply.header("Retry-After", String(launch.body.retryAfterSeconds));
    return reply.code(launch.status).send(launch.body);
  } catch (error) {
    if (error instanceof TaskConflict) return reply.code(409).send({error:error.message,detail:error.detail});
    throw error;
  }
}

export function registerTaskIntake(app: FastifyInstance, key: string | undefined, store: TaskRepository, config?:TaskLaunch) {
  return app.register(async api => {
    api.decorateRequest("taskSource", "");
    api.addHook("onRequest", async (req, reply) => {
      const error = authorizeIntake(req,reply,key);
      if (error) return error;
      if (req.routeOptions.url === "/tasks" && req.method === "POST") return;
      const source = req.headers["x-switchboard-source"];
      if (!validSource(source)) return reply.code(400).send({error:"Expected X-Switchboard-Source header"});
      req.taskSource = source;
    });
    api.addHook("onSend", async (req, reply, payload) => {
      if (req.routeOptions.url !== "/tasks" || req.method !== "POST" || !store.gate || typeof payload !== "string") return payload;
      const result = JSON.parse(payload);
      const source = req.taskSource;
      const status = reply.statusCode;
      const reason = result.message ?? result.error ?? ("HTTP " + status);
      if (!req.newTask) store.gate.record(source, result.detail?.taskId ?? result.id ?? null, source ? req.body : null, status, result, reason);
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
    api.post("/tasks", {bodyLimit:65536}, async (req,reply)=>submission(req,reply,store));
    if(store.receipt) api.get<{Params:{key:string}}>("/task-receipts/:key",async(req,reply)=>
      store.receipt!(req.taskSource,req.params.key)??reply.code(404).send({error:"Unknown submission"}));
    api.get<{ Params: { id: string } }>("/tasks/:id", async (req, reply) => {
      const task = store.lookup(req.taskSource, req.params.id);
      return task ?? reply.code(404).send({ error: "unknown task" });
    });
  });
}

declare module "fastify" {
  interface FastifyRequest { taskSource: string; intakeSession?: boolean; newTask?: boolean }
}
