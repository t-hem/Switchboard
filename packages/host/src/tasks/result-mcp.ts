import { TaskCallbacks } from "./callbacks.js";
import { contextTool, readContext, notifyTool, OwnerNotifications } from "./integrations.js";
import {
  Approvals,
  approvalTool,
  escalationTool,
  childTool,
  relatedRequest,
  type Relation,
} from "./workflow.js";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { bearerToken } from "../auth.js";
import type { TaskLaunch } from "./routing.js";
import type { TaskRequest } from "./intake.js";
import { object, type HttpServer } from "./launch-request.js";

export type Binding = {
  delivery?: import("./adapters.js").DeliveryAdapter;
  servers: { name: string; url: string }[];
  token: string;
  tools?: string[];
  model?: string;
};
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const resultTool = {
  name: "report_result",
  description: "Report this task's final findings and artifact references to its requesting application.",
  inputSchema: {
    type: "object",
    required: ["findings"],
    properties: {
      findings: { anyOf: [{ type: "string", minLength: 1 }, { type: "object" }, { type: "array" }] },
      artifacts: { type: "array", items: { type: "string" } },
    },
    additionalProperties: false,
  },
};

export function sharedTools(integrations?: import("./integrations.js").Integrations) {
  return [
    resultTool,
    approvalTool,
    escalationTool,
    childTool,
    ...(integrations?.ownerWebhook ? [notifyTool] : []),
    ...(integrations?.context ? [contextTool] : []),
  ];
}

async function connect(server: HttpServer) {
  const client = new Client({ name: "switchboard", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: server.headers, redirect: "error" },
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(30000), ...(init?.signal ? [init.signal] : [])]),
      }),
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close();
    throw error;
  }
  return {
    client,
    close: async () => {
      await transport.terminateSession().catch(() => {});
      await client.close();
    },
  };
}

async function upstream(client: Client, method: string, params: Record<string, unknown>, allowed?: string[]) {
  if (method === "tools/list") {
    const list = await client.listTools(typeof params.cursor === "string" ? { cursor: params.cursor } : {});
    return { ...list, tools: list.tools.filter((t) => !allowed || allowed.includes(t.name)) };
  }
  if (typeof params.name !== "string" || (allowed && !allowed.includes(params.name)))
    throw Error("Tool unavailable");
  return await client.callTool({
    name: params.name,
    arguments: object(params.arguments) ? params.arguments : {},
  });
}

export class ResultMcp {
  private clients = new Map<
    string,
    { connection: ReturnType<typeof connect>; inFlight: number; lastUse: number }
  >();

  private async relay(
    attempt: string,
    server: HttpServer,
    method: string,
    params: Record<string, unknown>,
    allowed?: string[],
  ) {
    const key = attempt + "/" + server.name;
    let entry = this.clients.get(key);
    if (!entry) {
      entry = { connection: connect(server), inFlight: 0, lastUse: Date.now() };
      this.clients.set(key, entry);
    }
    entry.inFlight++;
    try {
      const { client } = await entry.connection;
      return await upstream(client, method, params, allowed);
    } catch (error) {
      // A failed call may already have changed upstream state. Reconnect only
      // on a subsequent request; never replay the operation here.
      if (this.clients.get(key) === entry) this.drop(key);
      throw error;
    } finally {
      entry.inFlight--;
      entry.lastUse = Date.now();
    }
  }
  private drop(key: string) {
    const entry = this.clients.get(key);
    this.clients.delete(key);
    return entry?.connection.then((c) => c.close()).catch(() => {});
  }
  private notifications: OwnerNotifications;
  readonly approvals: Approvals;
  constructor(
    private db: DatabaseSync,
    private acceptRelated: (
      source: string,
      request: TaskRequest,
      link: Relation,
    ) => Promise<{ id: string; created: boolean }>,
  ) {
    this.notifications = new OwnerNotifications(db);
    this.approvals = new Approvals(db);
    db.exec(`CREATE TABLE IF NOT EXISTS attempt_tokens(attempt TEXT PRIMARY KEY,hash TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS task_stops(task TEXT PRIMARY KEY, acknowledged INTEGER NOT NULL DEFAULT 0);`);
  }
  private saveResult(task: string, attempt: string, result: unknown) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db
        .prepare(
          `SELECT t.status,t.result,a.plan,a.id AS latest FROM tasks t JOIN task_attempts a ON t.id=a.task_id
        WHERE t.id=? ORDER BY a.rowid DESC LIMIT 1`,
        )
        .get(task);
      if (
        current?.latest !== attempt ||
        current.status === "paused" ||
        (current.result !== null && !isDeepStrictEqual(JSON.parse(String(current.result)), result))
      ) {
        this.db.exec("ROLLBACK");
        return false;
      }
      if (current.result === null) {
        this.db
          .prepare("UPDATE tasks SET result=?,status='completed' WHERE id=?")
          .run(JSON.stringify(result), task);
        if(JSON.parse(String(current.plan??"null"))?.onCompletion==="close")
          this.db.prepare("INSERT OR IGNORE INTO task_stops(task) VALUES(?)").run(task);
        this.db.prepare("INSERT INTO task_events VALUES(?,?,'Result reported')").run(task, Date.now());
      }
      this.db.exec("COMMIT");
      return true;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  register(app: FastifyInstance, config?: TaskLaunch) {
    const callbacks = new TaskCallbacks(this.db, config);
    app.addHook("onListen", async () => callbacks.start());
    app.addHook("preClose", async () => callbacks.stop());
    const cleanup = setInterval(() => {
      for (const [key, entry] of this.clients)
        if (!entry.inFlight && Date.now() - entry.lastUse > 600_000) void this.drop(key);
    }, 60000).unref();
    app.addHook("onClose", async () => {
      clearInterval(cleanup);
      await Promise.all([...this.clients.keys()].map((key) => this.drop(key)));
    });
    app.post<{ Params: { name: string } }>("/task-mcp/:name", { bodyLimit: 262144 }, async (req, reply) => {
      if (req.headers.origin)
        return reply.code(403).send({ error: "MCP endpoint requires a non-browser client" });
      const token = bearerToken(req.headers.authorization);
      const row =
        token &&
        this.db
          .prepare(
            `SELECT t.*,a.id AS attempt,json_extract(a.plan,'$.delivery') AS delivery FROM attempt_tokens k JOIN task_attempts a ON k.attempt=a.id
        JOIN tasks t ON t.id=a.task_id WHERE k.hash=? AND a.id=(SELECT id FROM task_attempts WHERE task_id=t.id ORDER BY rowid DESC LIMIT 1)`,
          )
          .get(digest(token));
      if (
        !row ||
        !["launching", "running", "reconciling", "awaiting_result", "paused", "completed"].includes(
          String(row.status),
        )
      )
        return reply.code(401).send({ error: "Invalid attempt credential" });
      const body = req.body;
      if (!object(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string")
        return reply.code(400).send({ error: "Invalid MCP request" });
      if (body.id === undefined) return reply.code(202).send();
      const answer = (result: unknown) => ({ jsonrpc: "2.0", id: body.id, result });
      const error = (code: number, message: string) => ({
        jsonrpc: "2.0",
        id: body.id,
        error: { code, message },
      });
      const params = object(body.params) ? body.params : {};
      const name = req.params.name;
      const launch = (JSON.parse(String(row.request)) as TaskRequest).launch;
      const integrations = config?.applications[String(row.source)]?.integrations;
      const external = launch?.mcpServers?.find((s) => s.name === name);
      if (name !== "switchboard" && (!external || row.status === "completed"))
        return error(-32602, "Server unavailable");
      if (
        row.status === "paused" &&
        body.method === "tools/call" &&
        (name !== "switchboard" || params.name !== "request_approval")
      )
        return error(-32602, "Task paused for approval");
      switch (body.method) {
        case "initialize":
          return answer({
            protocolVersion: ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"].includes(
              String(params.protocolVersion),
            )
              ? params.protocolVersion
              : "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name, version: "1" },
          });
        case "ping":
          return answer({});
        case "tools/list":
        case "tools/call":
          if (external) {
            try {
              const response = await this.relay(
                String(row.attempt),
                external,
                body.method,
                params,
                launch?.tools,
              );
              const terminal = config?.applications[String(row.source)]?.resultTools;
              if (
                body.method === "tools/call" &&
                typeof params.name === "string" &&
                terminal &&
                Object.hasOwn(terminal, name) &&
                terminal[name]?.includes(params.name) &&
                !("isError" in response && response.isError)
              ) {
                if (
                  !this.saveResult(String(row.id), String(row.attempt), {
                    findings:
                      "structuredContent" in response
                        ? response.structuredContent
                        : "content" in response
                          ? response.content
                          : null,
                    server: name,
                    tool: params.name,
                  })
                )
                  return error(-32602, "A different result or newer attempt already exists");
              }
              return answer(response);
            } catch {
              return error(-32603, "Upstream MCP request failed or tool unavailable");
            }
          }
          const claudeChat = row.delivery === "claude-v1" && row.status === "running";
          if (body.method === "tools/list") {
            const tools = sharedTools(integrations);
            return answer({tools: row.delivery === "claude-v1" ? [...tools, {
              name:"receive_followup", description:"Read a follow-up message for this chat by delivery ID.",
              inputSchema:{type:"object", properties:{id:{type:"string"}}, required:["id"], additionalProperties:false}
            }] : tools});
          }
          if (params.name === "receive_followup" && claudeChat && object(params.arguments) && typeof params.arguments.id === "string") {
            const message = this.db.prepare("SELECT content FROM deliveries WHERE attempt=? AND id=? AND state='uncertain'")
              .get(row.attempt!, params.arguments.id);
            if (!message) return error(-32602, "Delivery unavailable");
            return answer({content:[{type:"text",text:String(message.content)}]});
          }
          if (params.name === "notify_owner" && integrations?.ownerWebhook && row.status !== "completed") {
            try {
              const value = await this.notifications.send(
                integrations.ownerWebhook,
                String(row.attempt),
                params.arguments,
              );
              return answer({
                content: [{ type: "text", text: value.state }],
                structuredContent: value,
                isError: value.state !== "sent",
              });
            } catch {
              return error(-32602, "Invalid notification or key conflict");
            }
          }
          if (params.name === "get_task_context" && integrations?.context && row.status !== "completed") {
            try {
              const context = await readContext(
                integrations.context,
                String(row.id),
                String(row.attempt),
                params.arguments,
              );
              return answer({
                content: [{ type: "text", text: JSON.stringify(context) }],
                structuredContent: { context },
              });
            } catch {
              return error(-32602, "Invalid query or context endpoint unavailable");
            }
          }
          if (params.name === "request_escalation" || params.name === "request_task") {
            if (row.status === "completed") return error(-32602, "Task already completed");
            try {
              const link: Relation = {
                parent: String(row.id),
                attempt: String(row.attempt),
                kind: params.name === "request_task" ? "child" : "escalation",
              };
              const source = String(row.source);
              const parent = JSON.parse(String(row.request)) as TaskRequest;
              const request = relatedRequest(
                parent,
                link,
                params.arguments,
                config?.applications[source]?.profiles ?? {},
              );
              const accepted = await this.acceptRelated(source, request, link);
              return answer({
                content: [{ type: "text", text: accepted.id }],
                structuredContent: { taskId: accepted.id },
              });
            } catch (e) {
              const failure = error(-32602, (e as Error).message);
              return object(e) && e.taskId ? {...failure,error:{...failure.error,data:{taskId:e.taskId}}} : failure;
            }
          }
          if (params.name === "request_approval") {
            try {
              const value = this.approvals.request(String(row.id), String(row.attempt), params.arguments);
              return answer({
                content: [{ type: "text", text: JSON.stringify(value) }],
                structuredContent: value,
              });
            } catch (e) {
              return error(-32602, (e as Error).message);
            }
          }
          if (params.name !== "report_result") return error(-32602, "Unknown tool");
          break;
        default:
          return error(-32601, "Unknown method");
      }
      const result = params.arguments;
      if (
        !object(result) ||
        !(
          (typeof result.findings === "string" && result.findings.trim()) ||
          object(result.findings) ||
          Array.isArray(result.findings)
        ) ||
        Object.keys(result).some((k) => k !== "findings" && k !== "artifacts") ||
        (result.artifacts !== undefined &&
          !(Array.isArray(result.artifacts) && result.artifacts.every((x) => typeof x === "string")))
      )
        return error(-32602, "Expected findings and optional artifact references");
      if (!this.saveResult(String(row.id), String(row.attempt), result))
        return error(-32602, "A different result or newer attempt already exists");
      return answer({
        content: [{ type: "text", text: "Result recorded" }],
        structuredContent: { taskId: row.id, accepted: true },
      });
    });
    for (const method of ["GET", "DELETE"] as const)
      app.route({
        method,
        url: "/task-mcp/:name",
        handler: (_req, reply) => reply.code(405).header("Allow", "POST").send(),
      });
  }
}
