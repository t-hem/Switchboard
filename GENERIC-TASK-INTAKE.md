# Generic task intake for Switchboard

## Submit from a new application

Every task request uses a shared application intake key, including requests on loopback. Use the HTTPS API origin on your tailnet. Find the URL reported by `tailscale serve status` on the intake host. Set the following headers on a JSON submission:

```http
Authorization: Bearer <taskIntakeKey>
Content-Type: application/json
```

`POST /tasks` requires the JSON fields `source`, `harness` and `model`. The source is a 1–64 character label containing letters, digits, underscores or hyphens. Missing fields return HTTP 400 with a `missing` array. A missing Authorization header returns 400 and an incorrect bearer returns 401. This example shows all fields of the flat launch format:

```json
{
  "source": "inventory",
  "id": "audit-42",
  "harness": "pi",
  "model": "openrouter/deepseek/deepseek-v4.1-flash",
  "cwd": "/path/to/existing/workspace",
  "label": "Inventory audit",
  "prompt": "Look up the inventory and report your findings.",
  "mcpServers": [
    {
      "name": "inventory",
      "transport": "http",
      "url": "http://127.0.0.1:7780/mcp",
      "headers": { "Authorization": "Bearer <upstream-service-token>" }
    }
  ],
  "tools": ["lookup_inventory"],
  "idempotencyKey": "inventory-audit-42"
}
```

Task creation waits for the gate decision and worker acknowledgement. Both `POST /tasks` and the application-authenticated `POST /sessions` return **201 Created** with `{"id":"switchboard-task-id","sessionId":"worker-pty-id"}`. Use the task ID to poll `GET /tasks/{id}` for results. Processing the prompt can continue after the create response.

The sending application owns retries. Capacity and cooldown failures return 429 with a `Retry-After` header in whole seconds. The JSON body includes `reason`, `id` and `retryAfterSeconds`. A full source returns `Application concurrency limit reached` and suggests checking again in five seconds or when its cooldown ends, whichever is later. A source blocked only by cooldown receives its remaining delay rounded up. Capacity still depends on an existing session releasing its slot. A JEV denial returns 403. An unavailable gate or worker returns 503. A definite refusal creates a failed history entry and releases the external ID and idempotency key for a later attempt. If the worker connection breaks after a create was sent, Switchboard returns 502 with `outcome: "unknown"` and the task ID. Look up that task before retrying. Switchboard checks the original attempt and keeps its deduplication keys. A restart cannot launch a request that never reached its worker.

The optional request `id` is the sending application's external ID (a nonblank string up to 256 characters). Reusing that ID or the idempotency key for an in-flight, launched or uncertain request within the same source returns HTTP 409. This also applies after successful completion. Requests without either identifier have no identity-based deduplication.

A duplicate response includes the original identifiers:

```json
{"error":"Duplicate task","detail":{"taskId":"switchboard-task-id","externalId":"inventory-001","sessionId":null}}
```

`detail.externalId` is null when the original submission omitted `id`. `sessionId` is the latest linked PTY session ID, or null before a PTY is linked. Changed content with a reused identifier also returns 409 and identifies the original record. If the two supplied identifiers refer to different tasks, the detail identifies the external-ID match. The existing receipt endpoint remains available for lookup by idempotency key.

Supply the source in the submission body. On task reads, receipt lookups, stop requests and follow-up deliveries, send `X-Switchboard-Source` alongside the same bearer. The Tasks source filter lists distinct sources from the selected host’s complete stored task history.

Omit `cwd` to use the host workspace. Omit `prompt` to open an interactive session with the requested model and MCP bindings. On workers with a supported adapter, use the task and session IDs from the create response for a later prompt. POST to `/tasks/{taskId}/sessions/{sessionId}/deliveries` with a body such as `{"mode":"immediate","content":"Please begin the audit.","idempotencyKey":"audit-first-turn"}`. The response is a delivery receipt. Poll the same URL with `/{deliveryId}` appended. See the [delivery mechanisms](FOLLOW-UP-DELIVERY.md#harness-support) and how [verified harness versions](FOLLOW-UP-DELIVERY.md#verified-versions) are checked. The `report_result` tool records final findings.

## Tasks and results

| Application operation | Request |
| --- | --- |
| Launch | `POST /tasks` with the shared intake bearer and source in the JSON body |
| Inspect task, attempts, events and findings | `GET /tasks/{taskId}` |
| Recover a submission by idempotency key | `GET /task-receipts/{key}` |
| Stop work | `DELETE /sessions/{taskId}` with the intake bearer |
| Add a prompt to the linked PTY | `POST /tasks/{taskId}/sessions/{sessionId}/deliveries` |
| Inspect a delivery | `GET /tasks/{taskId}/sessions/{sessionId}/deliveries/{deliveryId}` |

Use the source header on all operations after launch. A stop response of 204 acknowledges the request. The worker confirms process exit separately. With the host administration bearer, the same DELETE route takes a **session ID** instead.

The shared MCP tool `report_result` accepts `findings` and optional `artifacts`. An exited PTY without a report leaves the task in `awaiting_result`. An application can supply its own HTTP MCP servers and permitted tool names. Switchboard filters tool discovery and invocation on those servers. Native file and shell permissions belong to the harness. History redacts submitted MCP headers. The intake host keeps the upstream credentials in its private task database and gives the worker an attempt-scoped credential.

## Host configuration

For local managed launches, configure the Linux tmux backend, install the requested harness, and set a machine-local `taskIntakeKey` of at least 24 characters, distinct from the host administration token. Any source using the shared credential can submit. The source label groups requests and scopes lookups and retries. All holders of the shared key can supply a source label.

The per-source `taskGate` defaults are `concurrency: 1`, `cooldownMs: 30000`, `deadlineMs: 300000` and JEV `threshold: 0.8`. The operator can toggle JEV in Settings and inspect the request, reply, local decision and JEV exchange there. Enabling JEV requires the intake service to have `OPENROUTER_API_KEY`. The host administration routes are `GET/PUT /task-gate`, `GET /task-gate/requests` and `GET /task-gate/requests/{id}`.

For optional source-specific routing, declare the source under `taskApplications` before configuring its profile. Requests still authenticate with the shared intake key. Configure `taskLaunch.hosts`, a worker-reachable `taskLaunch.mcpBaseUrl`, and source profiles under `taskLaunch.applications`. Configured profiles reference a host, workspace, absolute working directory and agent. They can restrict MCP destinations with `mcpUrls`, recognize successful upstream result tools with `resultTools`, and choose whether a completed temporary session closes. A compatible worker must advertise the requested harness in `GET /health`. See the [Linux deployment and recovery guide](LINUX-SESSIONS.md).

## Optional application integrations

- `request_approval` records a question and pauses managed tool calls. Operators inspect `GET /task-approvals` and send `{"decision":"approved"}` or `{"decision":"denied"}` to `PUT /task-approvals/{id}` with the host administration bearer. The agent can repeat the question to read the decision.
- `request_task` and `request_escalation` submit related work through the same launch checks. Their arguments include instructions, context and a stable key. Escalation also requires a configured profile.
- `integrations.context` accepts a URL and bearer token under the configured source. It enables `get_task_context`, which posts the task ID, attempt ID and agent query to the application's endpoint.
- `integrations.callback` accepts a URL and a signing secret of at least 24 characters. Verify `x-switchboard-signature` as `sha256=` plus the hexadecimal HMAC-SHA256 of the raw body. Deduplicate by `eventId`, return a 2xx acknowledgement, and read the task for current status and findings. Delivery can repeat or arrive out of order.

## Integration cleanup

- [x] Removed the outbound Agent Discord registration/disconnect sender and the Discord-specific `notify_owner` MCP tool. Older configuration entries `agentDiscordPresence` and `integrations.ownerWebhook` can be removed. Existing local exit records still support worker reconciliation.
