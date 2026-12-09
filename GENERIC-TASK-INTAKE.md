# Generic task intake for Switchboard

## Submit from a new application

Every task request uses a shared application intake key, including requests on loopback. Use the HTTPS API origin on your tailnet. On this host it is `https://tom-ai-machine.mogera-pirate.ts.net:8443`. Set the following headers on a JSON submission:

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

Omit `cwd` to use the host workspace. Omit `prompt` to open an interactive session with the requested model and MCP bindings. On workers with a supported adapter, use the task and session IDs from the create response for a later prompt. POST to `/tasks/{taskId}/sessions/{sessionId}/deliveries` with a body such as `{"mode":"immediate","content":"Please begin the audit.","idempotencyKey":"audit-first-turn"}`. The response is a delivery receipt. Poll the same URL with `/{deliveryId}` appended. See the [verified harness versions and delivery mechanisms](FOLLOW-UP-DELIVERY.md#implementation-checkpoints). The `report_result` tool records final findings.

- [x] Enforce the shared intake credential and required source, harness and model. Verified all 122 host tests, mobile task history, a promptless real Pi receiving its first turn via the delivery API, and a later update across daemon restarts. Through the live HTTPS tailnet API, missing or incorrect credentials and missing fields produced the expected errors. The promptless smoke-test source appeared in history. The test session was closed and the four original tmux panes retained their process IDs.

- [x] Return the worker’s PTY ID on creation, record refusals in history and leave retries to the caller. Tested concurrent duplicates, gate rejection and worker restart using an isolated controller and tmux worker.

## Earlier implementation checkpoints

- [x] Verify immediate duplicate conflicts on both task submission routes, across simultaneous requests and restarts, with and without a linked PTY. All 122 host tests and the isolated task-launch rehearsal passed. Verified schema migration and tmux pane continuity on tom-ai-machine.
- [x] Verify a previously unknown app on a host with no application entries. A duplicate submission launched one tmux PTY with the requested harness, prompt and MCP configuration.
- [x] Activate generic intake on tom-ai-machine. Verified keyless, shared-key and registered receipt lookup, rejection of a malformed submission, and survival of the four existing tmux sessions. All 120 host tests and the isolated task-launch rehearsal passed.


**Resume here** — T1–T10 are complete on isolated development branches. T10 verification and the job-finder revision are recorded below. Regular traffic requires a separate deployment decision.

## Ownership and first contract

Applications decide what to investigate and retain their own records. Switchboard manages tasks, launch policy and terminal sessions. Harnesses own model interaction and tools. Agent Discord owns presence, routing and conversation moderation.

Proposed POST /tasks bodies from two independently authenticated applications:

~~~json
{"version":1,"instructions":"Draft a résumé for review.","context":{"posting_id":"gh-123","resume_revision":"r7"},"deduplication_key":"gh-123:r7"}
~~~

~~~json
{"version":1,"instructions":"Investigate the recurring TTS timeout.","context":{"incident_id":"tts-42","log_excerpt":"timeout waiting for playback"},"deduplication_key":"tts-42"}
~~~

Derive the source application from its configured credential. Persist the accepted JSON and return HTTP 202 with a task ID after the transaction commits. GET /tasks/{id} returns status, result and authorized artifact references. Context can grow with each client. Execution-affecting fields require explicit validation and support. A reference to a client-local path requires an agreed transfer or retrieval mechanism before a remote agent can use it.

## Implementation checkpoints

Commit each checked step with its verification result here. Keep Resume here current. Split independently shippable tools and harness adapters into individual commits and record each before starting the next.

- [x] T0. Write this design and implementation runbook. Checked the example requests against the proposed envelope and identified the existing host session API as the launch boundary.
- [x] T1. Put the versioned schema, examples and contract tests together. Require meaningful instructions, bound request size, and accept arbitrary JSON object keys inside context. Authenticate the application and authorize lookup by owner. Test missing fields, unsupported versions, both fixture clients and a new context field accepted without a server change.
- [x] T2. Add a durable task store with task ID, caller identity, request, status, attempt/session links, events and result. Record acceptance before dispatch. Scope deduplication keys and external IDs to the caller and return HTTP 409 with the original identifiers on reuse. Test concurrent requests, process restart, and two callers using the same key.
- [x] T3. Gate every launch, including child tasks and escalation. Atomically reserve capacity, check relevant existing work, enforce configured concurrency, deadlines and cooldowns. Put the proposed JEV decision immediately before provisioning and record its reason. If a required gate is unavailable, leave the task pending with a visible reason. Set operational thresholds with the owner before enabling automated dispatch. Advertise token limits only for profiles where consumption can be measured and bounded.
- [x] T4. Resolve requested host, profile and workspace against server-owned allowlists. Use configured low-cost defaults and permitted fallback profiles. Persist a stable attempt key before invoking POST /sessions. Reconcile ambiguous create outcomes against the selected host before retry or fallback. Test crashes around creation, host unavailability and persistent tmux reattachment. Reject requested permission restrictions that the chosen runtime cannot enforce.
- [x] T5. Add initial prompt delivery per supported harness. Serialize instructions and structured context, use literal argv or a private prompt file when supported, and use a harness-confirmed ready point for interactive input. Test multiline text, quotes, control characters, Unicode and large context. Record a capability matrix for Codex, Claude Code, Vibe and Pi. Expose unsupported combinations before launch.
- [x] T6. Add a session-scoped MCP report_result tool. Authenticate the attempt server-side. Atomically persist findings and artifact references, returning the same acknowledgement on repeat delivery. Keep results after the PTY closes. Record a session exit without a result as an unresolved attempt. Test stale attempts, terminal exit, repeat reports and cross-caller access.
- [x] T7. Add request_approval, request_escalation, request_task, get_task_context and notify_owner in individual checkpoints. Persist approval decisions and paused status. Carry context and parent linkage into gated escalation and child requests. Restrict context fetches to the requesting app's configured integration. Keep Discord webhook credentials server-side. For callbacks use preconfigured destinations, signed event IDs and bounded retries, retaining polling as a recovery path.
- [x] T8. Add authenticated context delivery to an identified managed session. Persist a delivery ID and report queued, delivered, failed or uncertain. Active messages wait for a safe interaction point. Immediate messages request a turn, with interruption available only when the caller and harness permit it. Test busy, disconnected and resumed sessions. After an ambiguous write expose uncertainty to avoid duplicate turns. Passive inbox retrieval and conversation policy belong to Agent Discord.
- [x] T9. Extend the machine UI with caller grouping, host selection, task history and linked sessions. Identify temporary task sessions and permanent agents explicitly. Apply the configured preservation policy on completion. Emit registration/disconnect events for actual managed-session transitions and reconcile presence after restart. Test browser detach and host restart with a surviving tmux session.
- [x] T10. Run both fixture clients end to end against a disposable host. Verify a duplicate submission creates one execution, the result survives session exit, and approval/escalation cannot bypass limits. Then migrate job-finder's HTTP adapter in its own repo. Save the task ID with the jobs stage, reconcile after restart, and run one draft-only task. Record the destination commit and observed result before enabling regular traffic.

## Release decisions

Record approved profile-to-host mappings, JEV policy, budget thresholds, retention, callback authentication and each harness's verified delivery capabilities as their checkpoints land. The first useful release is authenticated intake through explicit result lookup, exercised by two different clients. More advanced tools can ship independently.
T1 implements the v1 HTTP contract in packages/host/src/tasks/intake.ts. Requests are bounded to 64 KiB. Both caller fixtures, isolation and invalid envelopes passed using Fastify injection. Workspace typecheck passed.

T2 wires the API into the host. To enable intake, add a taskApplications object to machine-local host.json mapping each application ID to a unique secret of at least 24 characters. Use a distinct host administration credential. Restart the host to load it. POST and GET use the application bearer token. Accepted work stays queued until dispatch is implemented. SQLite stores requests and events in tasks.sqlite under SWITCHBOARD_DIR. Two workspace builds and typechecks passed, 105 host tests passed, and a disposable daemon smoke verified eight concurrent HTTP retries and lookup across a daemon restart. Production configuration has not been changed.

### T3 integration reference

- [x] Inspect AI-Project for an existing JEV client. At revision 31d99fef, src/runtime/backends/decisions/openrouter_jev.py implements an in-process Python client for OpenRouter's System One endpoint. It posts model, state and typed questions to https://openrouter.ai/api/v1/systemone with bearer authentication and a 30-second timeout. Its default model is typesafe/jev-1.13. The caller owns policy.
- [x] Implement the Switchboard launch decision using this wire contract and Switchboard-owned credentials. Run deterministic limits first so duplicate or over-capacity requests do not incur a model call. For an eligible request, evaluate whether a new session is warranted given the task and existing attempts. Persist the decision and exact model version. Keep the task pending when the required decision is unavailable or uncertain.
- [x] Verify with fixture responses before enabling provider calls. The gameplay confidence and margin in AI-Project are application-specific. Provisional launch defaults and outgoing fields are documented below. Token budgets remain profile-dependent.

T3 backend checkpoint. Application submissions now reserve a host-local slot before optional JEV evaluation. Configure taskGate in host.json with concurrency (per source, default 1), cooldownMs (30000), deadlineMs (300000) and threshold (0.8). JEV defaults off; the operator switch is persisted in tasks.sqlite. When enabled, the daemon reads OPENROUTER_API_KEY from its service environment and sends instructions and up to eight recent same-source instruction summaries. Context fields stay local. Provider errors and uncertain decisions hold the task. Ready authorizations expire at their deadline; T4 will consume them to launch. A held task is available for inspection, with no automatic resubmission. HTTP retries reuse their original task. Host-admin endpoints GET/PUT /task-gate and GET /task-gate/requests[/id] expose the flag and per-request audit. Application credentials cannot administer the gate. A fixture test covers both gate modes, key conflicts, retries, concurrency, cooldown and provider response capture.

T3 operator checkpoint. At the bottom of Settings, choose the task-intake host, toggle “Use JEV for new task PTYs” or open “Inspect incoming requests”. The newest 200 requests show source, time, HTTP status and the decision reason. Open a row for formatted input, Switchboard response and any JEV exchange. Refresh to see an outstanding decision finish. This applies to external application task submissions; manual operator sessions use the existing session API. Verified in Chromium at 390 px against disposable hosts, including toggling JEV, viewing a cooldown and inspecting a missing-credential decision. The JEV response path was exercised with a provider fixture. No production or paid call was made.

T3 durability check. Task acceptance and its initial inspection record commit together. An expired reservation retains its original decision in the inspector. Final verification passed both workspace typechecks/builds, all 107 host tests and the mobile Chromium flow. Fixture cases include provider approval, transport failure and reservation expiry.

### T4 managed launch

Development branch t4-managed-launch uses the sibling Switchboard-t4 worktree. Build and test with Node 22.23.2. Keep fixtures on dedicated ports, config directories, tmux sockets and systemd units.

- [x] Add optional v1 execution preferences (profile, host and workspace IDs) and parse host-owned per-application routes. Each profile lists permitted candidates in cost/preference order. Credentials, cwd, agent and argv come from host.json. Permission fields and raw caller launch options fail validation.
- [x] Consume reservations and persist attempt identity before calling the selected host. Reconcile attempts after interruption.
- [x] Exercise fallback, ambiguous creation, concurrency and real tmux recovery with disposable services.

The dispatcher starts after the intake host binds its listener. Without taskLaunch, the existing gate-only mode remains available. Each authorized task claims a SQLite attempt before sending one create request. Its slot stays occupied while the child runs or its outcome is uncertain. Recovery uses only the recorded host origin and attempt key. Exit releases capacity and moves the task to awaiting_result. A transport failure after dispatch never triggers an automatic second create. Both workspace builds/typechecks and the existing 107 tests passed in the isolated worktree.

Example intake-host configuration fragment. The application ID must also exist in taskApplications. Use the actual target host admin token in the operator-local configuration. The target owns the named agents.json entry and its filesystem.

~~~json
{
  "taskLaunch": {
    "hosts": { "worker": { "url": "http://worker:7777", "token": "<target host admin token>" } },
    "applications": {
      "job-finder": {
        "defaultProfile": "routine",
        "profiles": {
          "routine": [
            { "host": "worker", "workspace": "drafts", "cwd": "/projects/drafts", "agent": "pi" }
          ]
        }
      }
    }
  }
}
~~~

T4 verification passed both workspace builds and typechecks, all 109 unit tests, and the disposable Linux acceptance run. To repeat after building, run `node packages/host/acceptance/task-launch.mjs` from the worktree root. Unit fixtures covered a lost create acknowledgement and unavailable or disallowed hosts. In the real test, both the controller and target were killed and restarted. A retried task retained one attempt, session ID and PID. The test waited for terminal output after WebSocket reattachment, sent a quit key, and verified exit code 23 and task status awaiting_result. The fixture used its own tmux owner, ports and data directories.

### T5 initial prompt delivery

- [x] Wire the target host’s startup-prompt capability into managed dispatch. Serialize the instructions and caller context as a JSON object. Stage it in a private file beside the target’s tmux start gate, then remove the file and exec the harness with one literal prompt argument. Host typecheck and all 109 existing tests passed.
- [x] Verify the full intake-to-process path, payload fidelity, cleanup, unsupported profiles and recovery. Record harness versions and delivery limits.

Transport checkpoint. The first argv witness received an empty prompt when the inline start script went through systemd-run. The target now publishes that fixed script atomically in its private gate directory and executes it from disk. The isolated tmux rehearsal subsequently delivered the entire 60 KB context to all four argv witnesses, removed each staged prompt and reattached to the same Pi fixture after both daemons restarted.

#### Managed initial prompt capability

The controller requires a target that advertises prompt support for the selected agent in GET /health. The target verifies the executable basename and combined registry/profile arguments again at creation. Operators can give a supported executable a different registry ID. Unrecognized commands, modes and option combinations are ineligible. An eligible fallback can still be selected before creation. Existing attempts retain their original startup inputs across controller upgrades.

| Harness inspected locally | Interactive startup interface | Supported profile flags (each takes one value) |
| --- | --- | --- |
| Codex CLI 0.174.0 | Positional PROMPT | --model, -m, --profile |
| Claude Code 2.1.339 | Positional prompt | --model, --agent |
| Vibe 3.0.3 | Positional INITIAL_PROMPT | --agent |
| Pi 0.87.1 | Positional message | --model, --provider, --thinking |

The target passes an end-of-options marker followed by a single JSON argument with instructions and context. The application intake limit remains 64 KiB. The staging file is private and removed before exec. As with any argv-based CLI, the prompt can be visible to local processes authorized to inspect the agent's command line. Existing operator-created sessions can still use their normal CLI arguments.

Final T5 verification passed both workspace typechecks and builds, all 112 host tests and the isolated task-launch acceptance script. Installed CLI help established the interactive interfaces above. Instrumented child processes verified exact delivery for each name through the real HTTP, SQLite, systemd and tmux path, including multiline text, Unicode, control characters, shell syntax and a 60 KB context. The restart/retry check observed one startup receipt for the surviving session. Model inference and provider authentication were outside this test.

### T6 intake and explicit results

- [x] Normalize the external launch envelope at authenticated task intake, retain v1 compatibility, and redact request headers in operator history and task lookup. A missing cwd selects the configured profile workspace. Requested stage directories must belong to that workspace. Configure exact upstream URLs in the application's mcpUrls array.
- [x] Bind the report tool to a durable attempt, expose scoped upstream tools, and wire the session creation and stop paths used by job-finder.
- [x] Verify adapters, results, retries, credential isolation and recovery. Workspace typechecks and builds passed, all 113 host tests passed, and both isolated acceptance runs passed.

T6 transport checkpoint. POST /tasks and the application-authenticated POST /sessions adapter accept the flat launch envelope. DELETE /sessions/{returned-id} requests a scoped stop. Each attempt gets a unique bearer credential for the intake host’s /task-mcp endpoints. Only its digest is retained by intake. Operator-approved upstream endpoints run behind a tool-filtering relay. The target generates private per-session harness configuration. Typechecks, builds, the existing host suite and the isolated four-harness tmux startup/recovery rehearsal passed.

#### Optional registered application profiles

1. Configure an application bearer credential in `taskApplications` on the intake host. Use it for submission, lookup and stop. Add a launch profile as in T4, with the agent set to the registered harness and its cwd set to the application's default working directory on the worker.
2. Set `taskLaunch.applications.<application>.mcpUrls` to the exact upstream HTTP MCP URLs the application may submit. The intake host connects to those URLs, so a loopback URL refers to the intake machine. For a remote worker, set `taskLaunch.mcpBaseUrl` to the intake origin reachable from that worker. Use HTTPS across untrusted networks. With local workers, Switchboard can derive a loopback origin.
3. POST the launch envelope to `/tasks` or to the job-finder-compatible `/sessions` route. The example below omits `cwd` to use the profile default. To select a stage directory, provide an existing absolute path under the configured profile directory on the worker. The caller owns the prompt, including its persona, skill instructions and posting text.

~~~json
{
  "harness": "pi",
  "model": "openrouter/deepseek/deepseek-v4.1-flash",
  "label": "jobs:example:assemble",
  "prompt": "Assemble the resume for this stage. Call get_task first and finalize_resume when finished.",
  "mcpServers": [{
    "name": "job-finder",
    "transport": "http",
    "url": "http://127.0.0.1:7780/mcp",
    "headers": { "Authorization": "Bearer <stage credential>" }
  }],
  "tools": ["get_task", "finalize_resume"],
  "idempotencyKey": "example-assemble-attempt"
}
~~~

4. Retain the returned ID and poll `GET /tasks/{id}` using the application credential. Reuse the same idempotency key and request on HTTP retries. The managed agent can call `report_result` with a `findings` string, object or array and optional `artifacts` array of reference strings. An identical repeat receives the same acknowledgement. Terminal exit before a report leaves the task in `awaiting_result`.
5. If a stage already ends with a specific application tool, configure its name under the application's `resultTools`, e.g. `{"job-finder":["finalize_resume"]}`. A successful call through the relay records the returned findings and the tool identity. Otherwise instruct the agent to call `report_result`. An application that owns the PTY lifetime can request teardown with `DELETE /sessions/{id}`; completed findings remain available.
6. Inspect submissions and gate decisions in Settings → Inspect incoming requests. Switchboard redacts MCP request headers in the inspector and task lookup. Upstream credentials are stored in the intake host's private task database for use by the relay. The worker receives an attempt-scoped credential. The tool list filters discovery and invocation on submitted MCP servers. Native file and shell permissions depend on the selected harness and execution profile.

#### Harness coverage

| Harness | Model and tool delivery | Verification |
| --- | --- | --- |
| Pi | Model flag and per-session extension exposing MCP tool names directly. With an explicit tools list, launch disables built-ins and ambient extensions. | Installed Pi 0.87.1 used a local streaming model fixture to call both an application tool and report_result. |
| Codex | Model flag and per-server MCP configuration overrides with a bearer-token environment variable. | CLI parsed the MCP configuration. Managed startup and recovery used a harness fixture. |
| Claude Code | Model flag and private strict MCP configuration file. | Managed startup and recovery used a harness fixture. |
| Vibe | Private VIBE_HOME with model and streamable HTTP MCP configuration. The requested model must resolve in the worker's Vibe configuration. | Configuration checked against the installed schema. Managed startup and recovery used a harness fixture. |

To repeat the checks after building, run `npm test`, `node packages/host/acceptance/task-launch.mjs` and `node packages/host/acceptance/pi-mcp.mjs`. Set `PI_BIN` to the installed Pi executable if the shell launcher depends on the user's home directory. The Pi test uses a temporary home and a disposable local model. Live provider credentials and a real job-finder stage are unnecessary for these checks.

### T7 shared tools and callbacks

- [x] Approval. Call request_approval with a question and poll by repeating that question. The task enters paused and refuses other managed tool calls. The operator lists pending requests with host-admin GET /task-approvals and submits {"decision":"approved"} or {"decision":"denied"} to PUT /task-approvals/{id}. Either decision returns control to the agent with the recorded answer. This pauses managed tools; the harness still owns its terminal and native operations. Application lookup includes the decision history.
- [x] Escalation. request_escalation takes instructions, context, a stable key and a configured profile. It submits under the parent's originating application, persists the attempt and parent linkage with acceptance, and runs the ordinary concurrency, cooldown and optional JEV checks. A held escalation remains visible through task lookup. Choose a stronger profile in operator configuration.
- [x] Child tasks. request_task accepts the same handoff as escalation with optional profile. It uses the application's default profile when omitted. Both tools return a task ID and include the parent's instructions, context and the supplied handoff context. Each child obtains its own gated attempt. Upstream MCP credentials are scoped to the original task.
- [x] Context. Set taskLaunch.applications.<app>.integrations.context to {"url":"https://app.example/task-context","token":"<server-side credential>"}. get_task_context accepts {"query":"..."} and POSTs taskId, attemptId and query to that fixed endpoint using bearer authentication. The application returns JSON (64 KiB maximum, five-second timeout). Redirects are disabled.
- [x] Owner notifications. Configure integrations.ownerWebhook with the full Discord webhook URL on intake. notify_owner accepts message (up to 2,000 characters) and key. The relay suppresses mentions and persists one delivery attempt per key. A timeout or interrupted send remains unconfirmed; replaying its key returns the stored state.
- [x] Callbacks. Configure integrations.callback with url and secret (at least 24 characters). Each newly recorded task event queues a callback in the same SQLite transaction. Verify the x-switchboard-signature header against sha256= followed by hex HMAC-SHA256 of the raw body using the secret. Deduplicate by eventId, return 2xx and poll GET /tasks/{taskId} for authoritative status and findings. Delivery can repeat or arrive out of order. Switchboard persists attempts across restarts and stops after five tries. Pending events stay bound to the original destination.

- [x] Verification. Both workspace typechecks and builds passed, as did all 115 host tests. The isolated tmux acceptance run exercised operator-only approval and completion on the same attempt. Integration tests covered approval persistence, denied decisions, child and escalation deduplication, concurrency and JEV holds, and child launch after capacity became available. Disposable HTTP services exercised context lookup, webhook deduplication, signed callback delivery and bounded retry across database reopen. The installed Pi acceptance test passed with a local model fixture.

Operators currently decide approvals through the host-admin HTTP API. A live agent retrieves the decision by repeating its approval question. T8 adds automatic decision delivery for live Pi sessions with a delivery adapter. The integration tests use local credentials and destinations; live Discord and external application endpoints still need deployment-specific verification.

### T8 managed chat delivery

- [x] Authenticated intake and durable receipts. POST /tasks/{task}/sessions/{session}/deliveries with the application bearer and {"content":"Additional context","mode":"active","idempotencyKey":"update-1"}. Poll GET on the same path plus /{deliveryId}. Find the PTY session ID in the task's attempts. The owner can send by default. Configure deliveryCallers on the receiving application's launch route to grant another registered caller such as Agent Discord delivery access. Each caller can read its own receipts.
- [x] Attempt-bound transfer and recovery. The adapter claims only on the latest running attempt, using its private bearer. Disconnection before claim leaves work queued. Claim commits uncertain before returning content. Only the matching receipt can acknowledge delivery; a lost claim or ambiguous harness write never retries the turn. A positive pre-write deferral can requeue. Exit or supersession fails queued requests. An operator decision for a live capable session queues an immediate, non-interrupting update in the decision transaction.
- [x] Pi delivery. New Pi attempts on a worker advertising piDeliveryVersion 1 receive a private adapter. Active and non-interrupting immediate messages start a turn when Pi is idle. Immediate messages take queue priority. To permit native Pi steering during a busy turn, set allowDeliveryInterrupt on the sender's launch route and send mode immediate with interrupt true. The adapter waits through pending input, editor drafts and UI prompts, rechecks readiness after claim, and acknowledges Pi's message_end event for the exact injected message. Receipt delivery means the chat accepted the content; the task result remains separate.


New managed tmux sessions support follow-ups on Pi, Vibe 3.2.1, Codex 0.174.0 and Claude Code 2.1.340. The worker advertises its adapter in health and the dispatcher records it at launch. Existing sessions without an adapter return a failed receipt. Pi supports authorized mid-turn interruption. Use active or non-interrupting immediate delivery on the other three. Claude reads the message through a session-scoped MCP tool when its wake hook fires. Poll the delivery receipt separately from the task result. See [follow-up delivery checkpoints](FOLLOW-UP-DELIVERY.md#implementation-checkpoints).

Follow-up feasibility testing for the other harnesses is complete. The separate [delivery experiments](FOLLOW-UP-DELIVERY.md) record live Claude Code, Codex and Vibe results and which receipts a future adapter can verify.

| Receipt | Meaning for the caller |
| --- | --- |
| queued | Switchboard has the content. Poll the receipt while the attempt is busy, paused or disconnected. |
| delivered | Pi emitted the matching chat message event. Poll the task separately for findings. |
| failed | Switchboard established that the queued message could not be delivered. Read the reason before choosing another session. |
| uncertain | Switchboard committed a claim and has no matching acknowledgement yet. Poll using the original delivery ID. Submitting a new key could start a second turn. |

- [x] Verify recovery and harness semantics. The host tests cover application isolation, delegated senders, permission to steer, retry-key conflicts, readiness changing during claim, operator input, repeated acknowledgements, missing acknowledgements, database reopen, session exit and approval wake-up. In the isolated acceptance run a real Pi in managed tmux waited through a busy turn, survived restarts of the intake and worker daemons, then delivered the original multiline update exactly once to a local model. Use the installed Pi CLI entry point as PI_BIN when running both acceptance scripts to exercise live Pi.

The final isolated verification passed both workspace typechecks and builds, all 117 host tests, and both acceptance scripts with the installed Pi and local model. The live Switchboard service was left running.

### T9 operator UI and managed presence

- [x] Persist the application, task ID and agent lifetime on new managed worker sessions. Each launch option can specify kind (temporary or permanent) and onCompletion (preserve or close). Defaults are temporary and preserve. Permanent agents always preserve their PTY. For temporary sessions configured to close, the explicit result and the stop request commit together. Recovery uses the existing scoped teardown path.
- [x] Presence. On each worker, optional host.json setting agentDiscordPresence accepts {"url":"https://agent-discord.example/presence","token":"<receiver credential>"}. The worker POSTs register and disconnect events with a bearer token, eventId, at, host, source, taskId, attemptId, sessionId, agent and kind. The receiver should deduplicate by eventId and return 2xx. SQLite preserves delivery order per session and retries with backoff across worker restarts. Confirmed tmux recovery reconciles registration. Opening, closing or switching browser clients does not affect presence.
- [x] Operator API. Host-admin GET /operator/tasks pages through task history with optional source and before filters. GET /operator/tasks/{id} returns findings, events and all linked attempts. GET /operator/task-routes lists permitted machines per application. PUT /operator/task-routes/{source} accepts {"host":"worker"} or {"host":null} for profile routing. The selection persists for upcoming dispatches; a request with an explicit permitted host uses that host. The selected machine must still satisfy the chosen profile and workspace.
- [x] Machine UI. Hosts and Applications group the same fleet sessions; application rows identify worker and lifetime. Older managed sessions are matched using the intake's stored attempt key and worker session ID. Tasks selects an intake host, filters by application, sets its worker, pages history and shows events, findings and attempts. Open session attaches to a matching configured worker when its inventory contains the PTY.
- [x] Reconcile operator-closed sessions. Workers retain an attempt-scoped confirmation of actual exit so intake can release capacity and update history even when an operator removes the terminal from inventory. Unreachable workers leave the outcome uncertain. Automatic teardown checks for removal after DELETE and retries a still-present target after ten seconds.

- [x] Verification. A mobile Chromium browser grouped sessions by application, selected a permitted worker, opened task history, attached to the linked PTY and detached. The Linux rehearsal restarted both daemons around a surviving tmux session, checked one registration and one subsequent disconnect, and confirmed that a completed temporary task configured to close lost its PTY while retaining its findings. Tests also exercised a rejected presence POST, ordered retry after restart, route persistence, and explicit host precedence. The receiver was a disposable local HTTP service.

To repeat the integrated rehearsal after building, run `node packages/host/acceptance/task-launch.mjs`. Set `PUPPETEER_MODULE` to a resolvable Puppeteer module and `CHROME_BIN` to the Chromium executable to include the mobile browser. Set `PI_BIN` to the installed Pi CLI entry point to include live Pi with the local model fixture. Worker presence requires the receiving Agent Discord deployment to accept the documented event contract.

Final isolated verification passed both workspace typechecks and builds, all 119 host tests, and the integrated mobile Chromium, tmux and live Pi rehearsal.

### T10 independent clients and draft verification

- [x] Two application bearers submitted distinct jobs and monitoring payloads to the same disposable intake and tmux worker. Concurrent retries produced one task and one PTY per caller, including when both callers used the same key. Cross-application lookup failed, approval blocked escalation, and after approval the parent still occupied capacity and its escalation was held. Both findings survived PTY teardown. Reproduce with the task-launch acceptance script after building.
- [x] Persist and recover job-finder's outbound submission in its own repository.
- [x] Run a draft stage through the real client and MCP bridge and record both revisions.

Any authenticated caller can recover a lost create acknowledgement with GET /task-receipts/{url-encoded-idempotency-key}. It returns just id and status, scoped to the same application as POST /tasks. A 404 is an observation at lookup time. Only an identical retry with the original key can safely resolve an in-flight POST.

Switchboard's application-scoped receipt endpoint and the two-client rehearsal are on branch `t10-client-verification`. The standalone client, v9 database migration, restart recovery and draft rehearsal are in job-finder `d5815ea` on `t10-switchboard-intake`. Its SWITCHBOARD-INTAKE.md contains the repeatable commands and configuration. No application-specific tool or workflow was added to Switchboard.

The draft rehearsal deliberately dropped job-finder's POST acknowledgement and killed the jobs process. After restart its worker bound the original Switchboard task ID to the stage. Exactly one POST and one managed Pi PTY produced a validated résumé via get_task, select_bullet and finalize_resume, using a scripted local model. The task result remained available after teardown; the jobs database recorded zero employer attempts. Both repositories built and typechecked; Switchboard passed 119 host tests and job-finder passed 135 tests. Regular traffic and production services were left unchanged.

- [x] Integrate T1–T10 into Switchboard `master` and the standalone intake into job-finder `main`. Job-finder merge `a3933b6` includes the answer bank and migrates either version 10 database layout to version 11. Both builds and typechecks passed, along with 119 Switchboard tests, 141 job-finder tests and the isolated Pi draft rehearsal.
- [ ] Roll out the built revision on each participating machine and run an operator draft with the configured model and application credential. On Linux, check `/health` for the tmux backend before restarting the Switchboard daemon. Keep the existing tmux owner, socket and state directory in place for session recovery.

- [x] Enable job-finder intake on `tom-ai-machine` with a local worker and a dedicated stage workspace. The local job-finder service configuration and Switchboard share an application bearer. The daemon launcher loads the configured OpenRouter key for optional JEV evaluation. After restart the operator API reported intake configured, JEV off and the local worker available to job-finder. The authenticated receipt lookup and request inspector responded, and all four existing tmux panes retained their process IDs. The local job-finder service was offline during this check. A live application draft and rollout on other machines remain open.

- [x] Switch tom-ai-machine to generic intake only. Removed the job-finder credential, launch profile and redundant local worker entry from the private host configuration. After the daemon restart, the job-finder source label worked with both keyless loopback access and the shared intake key. JEV remained off and all four live tmux panes retained their process IDs. Clients using the retired application credential must omit it for local requests or use the shared intake key.
