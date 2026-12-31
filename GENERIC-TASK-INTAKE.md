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

`tools` limits which tools of the task's MCP servers the agent sees. On Pi it is also the whole tool set: the worker passes it to the Pi adapter as a tool policy (`--tools` with only those MCP tools), so Pi's built-in and extension tools are off. A Pi worker whose adapter lacks `toolPolicy` gets no such task. Other harnesses keep their native tools.

Task creation waits for the gate decision and worker acknowledgement. Both `POST /tasks` and the application-authenticated `POST /sessions` return **201 Created** with `{"id":"switchboard-task-id","sessionId":"worker-pty-id"}`. Use the task ID to poll `GET /tasks/{id}` for results. Processing the prompt can continue after the create response.

The sending application owns retries. Capacity and cooldown failures return 429 with a `Retry-After` header in whole seconds. The JSON body includes `reason`, `id` and `retryAfterSeconds`. A full source returns `Application concurrency limit reached` and suggests checking again in five seconds or when its cooldown ends, whichever is later. A source blocked only by cooldown receives its remaining delay rounded up. Capacity still depends on an existing session releasing its slot. A JEV denial returns 403. An unavailable gate or worker returns 503. A definite refusal creates a failed history entry and releases the external ID and idempotency key for a later attempt. If the worker connection breaks after a create was sent, Switchboard returns 502 with `outcome: "unknown"` and the task ID. Look up that task before retrying. Switchboard checks the original attempt and keeps its deduplication keys. A restart cannot launch a request that never reached its worker.

The optional request `id` is the sending application's external ID (a nonblank string up to 256 characters). Reusing that ID or the idempotency key for an in-flight, launched or uncertain request within the same source returns HTTP 409. This also applies after successful completion. Requests without either identifier have no identity-based deduplication.

A duplicate response includes the original identifiers:

```json
{"error":"Duplicate task","detail":{"taskId":"switchboard-task-id","externalId":"inventory-001","sessionId":null}}
```

`detail.externalId` is null when the original submission omitted `id`. `sessionId` is the latest linked PTY session ID, or null before a PTY is linked. Changed content with a reused identifier also returns 409 and identifies the original record. If the two supplied identifiers refer to different tasks, the detail identifies the external-ID match. The existing receipt endpoint remains available for lookup by idempotency key.

Supply the source in the submission body. On task reads, receipt lookups, stop requests and follow-up deliveries, send `X-Switchboard-Source` alongside the same bearer. The Tasks source filter lists distinct sources from the selected host’s complete stored task history.

Omit `cwd` to use the host workspace. Omit `prompt` to open an interactive session with the requested model and MCP bindings. Tasks launch only on workers with Bridge task launches (`bridge.tasks`). The task `prompt` is sent as the first delivery. It can hold up to 65,536 characters; a longer one is refused with 400. Use the task and session IDs from the create response for a later prompt. POST to `/tasks/{taskId}/sessions/{sessionId}/deliveries` with a body such as `{"mode":"immediate","content":"Please begin the audit.","idempotencyKey":"audit-first-turn"}`. The response is a delivery receipt. Poll the same URL with `/{deliveryId}` appended. See [follow-up delivery](FOLLOW-UP-DELIVERY.md). The `report_result` tool records final findings.

### Run a task in a sandbox

Add `"sandbox": "<profile>"` to run the task's harness under [bubblewrap](https://github.com/containers/bubblewrap). The worker's `host.json` defines the profile; the request can only name it. The task runs in that sandbox or not at all: a worker that doesn't list the profile in `GET /health` (`sandboxes`) gets no such task, and a launch that can't be sandboxed is refused with the reason. Only Vibe is supported so far.

Inside, the harness can write its `cwd` and a private home that is discarded at the end. It sees its own processes only, has no network, and gets a minimal environment. Two things lead out: this task's `/task-mcp/` endpoints, and the profile's model helper. Anything a task leaves in its `cwd` is untrusted: don't run git, tests or scripts there outside the sandbox, and don't follow its links.

If the sandbox or its model helper fails after the launch, the task becomes `failed`, and `execution.error` is `{ "code": "sandbox_failed", "message": <why> }`.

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

The shared MCP tool `report_result` accepts `findings` and optional `artifacts`. While Switchboard is down the call fails in the agent's session, where the sending application can't see it. The tool's description tells the agent to wait and repeat the same report, which is safe. An application whose agents report through its own MCP server should say the same in its prompt. An exited PTY without a report leaves the task in `awaiting_result`. A task whose model request fails after the harness's own retries reads as `stalled` on `GET /tasks/{id}` and `GET /task-receipts/{key}`. Its PTY stays open and idle at the prompt. The task read adds `stall: { stopReason, message, at }`, where `message` is the harness error text when it has one, and history records the event. The status returns to `running` when the agent starts another run, for example after a follow-up delivery. A stall comes from the session binding's failed-turn event, which the worker reports in its session inventory. `GET /tasks/{id}` and `GET /task-receipts/{key}` also return `execution`, the v2 view of the terminal alone, independent of any business result:

```json
{"version":2,"id":"t17","sessionId":"s4","status":"complete","reason":"requested_close","exitCode":null,"signal":null,"endedAt":"2026-12-23T20:00:00.000Z","error":null}
```

`status` is `pending` (not launched yet), `open` (the PTY exists; a failed model turn or silence does not close it), `complete` (closure observed: `reason` is `exited` or `requested_close`, with `exitCode` when known; a stop the worker acknowledged reads `requested_close` with `endedAt: null` until it confirms the exit), `error` (a definitive launch failure, with `error.code` `spawn_refused`, `sandbox_failed` or `not_launched`) or `unknown` (a lost worker reply or unreachable host, until reconciled; never reported as a closure). `awaiting_result` and `stalled` remain in the v1 `status` during the transition. New consumers should read `execution` for the terminal and their own finish tool for the outcome.

An application can supply its own HTTP MCP servers and permitted tool names. Switchboard filters tool discovery and invocation on those servers. Native file and shell permissions belong to the harness, except on Pi, where a tool list leaves only the listed MCP tools. History redacts submitted MCP headers. The intake host keeps the upstream credentials in its private task database and gives the worker an attempt-scoped credential.

## Host configuration

For local managed launches, configure the Linux tmux backend, install the requested harness, and set a machine-local `taskIntakeKey` of at least 24 characters, distinct from the host administration token. Any source using the shared credential can submit. The source label groups requests and scopes lookups and retries. All holders of the shared key can supply a source label.

The per-source `taskGate` defaults are `concurrency: 1`, `cooldownMs: 30000`, `deadlineMs: 300000` and JEV `threshold: 0.8`. The web client no longer offers a JEV switch; `PUT /task-gate` still turns it on, which requires the intake service to have `OPENROUTER_API_KEY`. **Settings → Tasks** shows each incoming request, the reply and local decision, and any JEV exchange. It also pins a source's new tasks to one worker (`PUT /operator/task-routes/{source}` with `{ "host": <name> | null }`); `null` returns the source to profile routing. The host administration routes are `GET/PUT /task-gate`, `GET /task-gate/requests` and `GET /task-gate/requests/{id}`.

For optional source-specific routing, declare the source under `taskApplications` before configuring its profile. Requests still authenticate with the shared intake key. Configure `taskLaunch.hosts`, a worker-reachable `taskLaunch.mcpBaseUrl`, and source profiles under `taskLaunch.applications`. Configured profiles reference a host, workspace, absolute working directory and agent. They can restrict MCP destinations with `mcpUrls`, recognize successful upstream result tools with `resultTools`, and choose whether a completed temporary session closes. A compatible worker must report a Bridge adapter for the requested harness with `launch`, `deliver` and `mcp` in `GET /health` (`agents[].bridge`), and set `bridgeTasks`. See the [Linux deployment and recovery guide](LINUX-SESSIONS.md).

A sandbox profile lives in the worker's `host.json`:

```json
"sandboxes": {
  "reviews": {
    "sources": ["review-app"],
    "cwdRoots": ["/home/me/.local/share/review-app/desks"],
    "read": ["/home/me/.local/share/uv/tools/mistral-vibe", "/home/me/.local/share/uv/python"],
    "files": { ".vibe/config.toml": "/home/me/.config/review-app/vibe.toml" },
    "env": { "MISTRAL_API_KEY": "dummy", "SSL_CERT_FILE": "{shared}/ca.pem" },
    "helper": ["/usr/bin/python3", "/opt/review-app/model_proxy.py", "{private}", "{shared}"]
  }
}
```

- **`sources`** lists the intake sources that may use it. **`cwdRoots`** lists the folders a task's `cwd` must be inside, after links are resolved.
- **`read`** adds read-only paths. `/usr`, parts of `/etc`, Node and Switchboard's `node_modules` are always readable. Paths that would expose the whole home folder or `/run` are refused.
- **`files`** are copied into the private home at launch. **`env`** adds variables; in `PATH`, `{path}` stands for the default one, which has Node. The task can read both, so put no secrets in them.
- **`helper`** is the sandbox's only way to a model. It runs outside, with your session's access. It gets a private folder and a shared one the sandbox can read, listens on `{shared}/proxy.sock` as an HTTP proxy, and prints `ready`. If it can't start, it prints one line saying why. Its stderr goes to the journal under `switchboard-sandbox`. When it stops, the task ends.
- **`memoryGB`** (default 8) limits the whole session's memory, including files in its `/tmp` and private home. At the limit, the kernel ends processes in that session only.
- A sandboxed task and its helper always run at a lower CPU priority (systemd `CPUWeight` 20, where the default is 100). They slow down before anything else does when the machine is busy.

## Optional application integrations

- `request_approval` records a question and pauses managed tool calls. Operators inspect `GET /task-approvals` and send `{"decision":"approved"}` or `{"decision":"denied"}` to `PUT /task-approvals/{id}` with the host administration bearer. The agent can repeat the question to read the decision.
- `request_task` and `request_escalation` submit related work through the same launch checks. Their arguments include instructions, context and a stable key. Escalation also requires a configured profile.
- `integrations.context` accepts a URL and bearer token under the configured source. It enables `get_task_context`, which posts the task ID, attempt ID and agent query to the application's endpoint.
- `integrations.callback` accepts a URL and a signing secret of at least 24 characters. Verify `x-switchboard-signature` as `sha256=` plus the hexadecimal HMAC-SHA256 of the raw body. Deduplicate by `eventId`, return a 2xx acknowledgement, and read the task for current status and findings. Delivery can repeat or arrive out of order.
