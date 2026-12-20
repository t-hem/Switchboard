import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A local stand-in for both sides of a managed attempt: Switchboard's delivery and MCP
 * endpoints, and the model API the harness talks to. No credentials, no network.
 *
 * A delivery check passes when the model receives the delivered text in a request
 * *and* the adapter acknowledges the matching receipt as delivered: the same two
 * pieces of evidence the original rehearsals used.
 */
export type ModelHandler = (path: string, body: string, res: http.ServerResponse) => boolean;

export class DeliveryFixture {
  readonly token = "fixture-only-" + randomUUID();
  readonly marker = "SBCHECK_" + randomUUID().replace(/-/g, "").slice(0, 12);
  readonly delivery = { id: randomUUID(), receipt: "fixture-receipt", content: "" };
  claims = 0;
  ack: Record<string, unknown> | null = null;
  retired = false;
  modelRequests = 0;
  markerSeen = false;
  /** Stall mode: the model rejects the delivered turn, and the adapter must report it. */
  stall = false;
  readonly stallMessage = "Switchboard stall check: rejected on purpose";
  turns: Record<string, unknown>[] = [];
  #server: http.Server | null = null;
  #origin = "";

  constructor(private readonly model: ModelHandler) {
    this.delivery.content = `Reply with one word. ${this.marker}`;
  }

  get origin(): string { return this.#origin; }
  get passed(): boolean {
    if (this.stall) return this.turns.some(t => t.stopReason === "error" && String(t.message).includes(this.stallMessage));
    return this.markerSeen && this.ack?.outcome === "delivered";
  }

  async start(): Promise<string> {
    this.#server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (c: string) => { body += c; });
      req.on("end", () => {
        try { this.#route(req, body, res); }
        catch (err) { res.writeHead(500).end(String(err)); }
      });
    });
    await new Promise<void>((resolve) => this.#server!.listen(0, "127.0.0.1", resolve));
    this.#origin = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this.#origin;
  }

  async stop(): Promise<void> {
    this.#server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.#server ? this.#server.close(() => resolve()) : resolve()));
  }

  #route(req: http.IncomingMessage, body: string, res: http.ServerResponse): void {
    const url = req.url ?? "";
    const authorised = req.headers.authorization === "Bearer " + this.token;
    if (url.startsWith("/task-delivery/")) {
      if (!authorised) return void res.writeHead(401).end();
      const op = url.slice("/task-delivery/".length);
      const json = body ? JSON.parse(body) as Record<string, unknown> : {};
      if (op === "claim") {
        // Hand out the one delivery once, and only to an adapter that says it is idle.
        if (this.claims || !json.idle) return void res.writeHead(204).end();
        this.claims++;
        return void sendJson(res, { ...this.delivery, interrupt: false });
      }
      if (op === "ack") { this.ack = json; return void res.writeHead(204).end(); }
      if (op === "retire") { this.retired = true; return void res.writeHead(204).end(); }
      if (op === "turn") { this.turns.push(json); return void res.writeHead(204).end(); }
      return void res.writeHead(404).end();
    }
    if (url.startsWith("/task-mcp/")) {
      if (!authorised) return void res.writeHead(401).end();
      return this.#mcp(url.slice("/task-mcp/".length), body, res);
    }
    if (body.includes(this.marker)) this.markerSeen = true;
    this.modelRequests++;
    if (this.stall && this.markerSeen) {
      // A 400 is final for every harness, so no retry budget delays the report.
      res.writeHead(400, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: this.stallMessage } }));
    }
    if (!this.model(url, body, res)) res.writeHead(404).end();
  }

  /** A minimal streamable-HTTP MCP server with one inert tool per configured server. */
  #mcp(name: string, body: string, res: http.ServerResponse): void {
    const { id, method, params } = JSON.parse(body) as { id?: unknown; method: string; params?: { name?: string; arguments?: { id?: unknown } } };
    if (id === undefined) return void res.writeHead(202).end();
    let result: unknown = {};
    if (method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "1" } };
    if (method === "tools/list") result = { tools: [
      { name: "report_result", description: "Fixture tool", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
      // Claude's chat reads a follow-up through this tool, as result-mcp serves it.
      { name: "receive_followup", description: "Read a follow-up message for this chat by delivery ID.",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } },
    ] };
    if (method === "tools/call") {
      if (params?.name === "receive_followup") {
        if (params.arguments?.id !== this.delivery.id) return sendJson(res, { jsonrpc: "2.0", id, error: { code: -32602, message: "Delivery unavailable" } });
        result = { content: [{ type: "text", text: this.delivery.content }] };
      } else result = { content: [{ type: "text", text: "recorded" }] };
    }
    sendJson(res, { jsonrpc: "2.0", id, result });
  }
}

export function sendJson(res: http.ServerResponse, value: unknown): void {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
}

export function sse(res: http.ServerResponse, events: [string | null, unknown][], done = false): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const [event, data] of events) res.write((event ? `event: ${event}\n` : "") + `data: ${JSON.stringify(data)}\n\n`);
  if (done) res.write("data: [DONE]\n\n");
  res.end();
}
