# Follow-up delivery to a managed PTY

Create a managed task on a compatible worker and use the returned task and session IDs. Omitting the initial prompt lets the caller send the first turn through this same interface. The worker selects its adapter at launch. Upgrading a worker enables adapters for new sessions. See the [task intake and authentication contract](GENERIC-TASK-INTAKE.md).

```http
POST /tasks/{taskId}/sessions/{sessionId}/deliveries
Authorization: Bearer <taskIntakeKey>
X-Switchboard-Source: inventory
Content-Type: application/json

{"mode":"active","content":"Check the revised count.","idempotencyKey":"revision-2"}
```

A 202 response contains the delivery ID. Poll the same URL with `/{deliveryId}` appended. Reusing the same key and payload returns the same receipt. A caller can read its own deliveries. A receiving source can grant other configured sources access through `deliveryCallers`.

| Receipt | Meaning |
| --- | --- |
| `queued` | Content is waiting for the attempt to accept a message. |
| `delivered` | The harness acknowledged the message in the conversation. Read the task separately for its result. |
| `failed` | Delivery was refused. The receipt includes the reason. |
| `uncertain` | A claim was issued and its acknowledgement is outstanding. Poll with the same ID to avoid creating a second turn. |

## Operator terminals

A Codex or Vibe terminal opened from the client or `POST /sessions` also accepts follow-up prompts when its harness version is verified (see below). Its session then reports `"delivery": "codex-v1"` or `"vibe-v1"`, and the delivery reaches whichever conversation the terminal shows, including after `/resume`.

```http
POST /sessions/{sessionId}/deliveries
Authorization: Bearer <host token, or SWITCHBOARD_DELIVERY_TOKEN from inside that terminal>
Content-Type: application/json

{"content":"Check the revised count.","idempotencyKey":"revision-2","mode":"immediate"}
```

The response is a `202` receipt in the same shape as a task delivery. Poll `GET /sessions/{sessionId}/deliveries/{deliveryId}`. `mode` is optional and only orders the queue; nothing interrupts a turn.

Processes in the terminal find `SWITCHBOARD_SESSION_ID`, `SWITCHBOARD_DELIVERY_ORIGIN` (this daemon on loopback) and `SWITCHBOARD_DELIVERY_TOKEN` in their environment. The token is valid for that terminal alone, so a harness plugin running there, such as Relay's, can queue prompts for its own conversation without the host token and without any per-machine setup. It is derived from the host token, so it survives a daemon restart and stops working if the host token changes. Queued deliveries are kept in memory: a daemon restart or the terminal's exit fails them, and the caller sees that in the receipt.

Claude Code and Pi terminals are not covered: their harnesses can be woken from inside by a plugin (an `asyncRewake` hook, a Pi extension), so they need no Switchboard route.

## Harness support

| Harness | How a follow-up reaches the agent | Receipt evidence |
| --- | --- | --- |
| Pi | The managed Pi extension checks for idle state, editor drafts and UI prompts. Authorized immediate requests can steer an active turn. | Matching Pi message-end event. |
| Vibe | The launch adapter relays the TUI's existing app-server stream and sends `session/turn/enqueue` for the bound session. | Matching user entry ID and session in `history/entryAdded`. |
| Codex | A private Unix socket connects the original TUI to its app-server. The relay observes the thread ID and submits a literal text turn when idle. | Completed user item carrying the delivery UUID in that thread. |
| Claude Code | A session-scoped hook wakes the conversation and asks Claude to read the pending message using `mcp__switchboard__receive_followup`. The caller's content travels in the tool response. | A matching PostToolUse event verifies the returned content. If the model skips the tool, the receipt stays uncertain. |

Choose `active` for ordinary input or `immediate` for queue priority. Only Pi supports `interrupt: true`, with `mode: "immediate"` and `allowDeliveryInterrupt` on the sender's configured route. Claude requires workspace trust for hooks. Its wake listener rearms on SessionStart or Stop and can wait up to seven days between events.

All four paths have been exercised with real harnesses and local model fixtures. Promptless launches and follow-up turns were verified in the original tmux pane. These adapters use structured harness input and preserve the operator's terminal input.

### Verified versions

The Codex, Vibe and Claude adapters depend on interfaces their harnesses do not promise to keep: Codex's experimental `app-server` and `--remote`, Vibe's launcher and app-server RPC, and Claude's hook and session flags. A host therefore enables one of these adapters only for a harness version that passed the **delivery check**. On any other version, a managed session still launches, but without follow-up delivery. Pi's adapter is an extension on a documented API and is not gated.

A version is verified when it is in the built-in list in `packages/host/src/delivery/versions.ts`, or when the check passed on this host. Results are recorded per adapter and exact version in `delivery-checks.json` beside `host.json`. The file is machine-local and never synced. A failed check on this host overrides the built-in list.

The check runs the installed harness through the real adapter, in a throwaway directory and a private tmux server, against a local fixture. The fixture plays both Switchboard's delivery and MCP endpoints and the harness's model API: Responses for Codex, Messages for Claude, chat completions for Vibe. It hands out one delivery. The check passes only when the model receives the delivered text **and** the adapter acknowledges the matching receipt as `delivered`. It never touches the operator's sessions or harness configuration, and needs no credentials or network. Each run takes a few seconds.

The [built-in version list](packages/host/src/delivery/versions.ts) is shared by all workers. A passing local check enables that version on the worker that ran it.

Ways to see and act on the status:

- **`GET /health`** (no auth): each gated agent carries `delivery: { adapter, version, status, verifiedVersions, lastCheck? }`, where `status` is `verified`, `unverified` or `failed`. `deliveryAdapter` is present only when delivery is on.
- **Daemon log**: at startup, every ten minutes, and after each check, the daemon logs a line when an agent's status changes, for example: `[delivery] codex: 0.177.4 is unverified for codex-v1 (verified: 0.174.0); follow-up delivery is off. Check: POST /delivery-checks/codex`.
- **Web client**: a banner lists agents whose delivery is off, with a button that runs the check.
- **`POST /delivery-checks/{agent}`** (host token): starts a check and returns `202` with a run ID. Only one check runs at a time, and a second request returns `409`. **`GET /delivery-checks`** lists recent runs, and the result also appears in `/health`.
- **CLI**: `npm run check:delivery -w @switchboard/host` lists the status. Pass agent names, or `--unverified`, to run checks and record them. The exit status is non-zero if any check fails. Add `--stall` to check instead that a model turn the fixture rejects is reported as a stalled task. Stall checks are not recorded and do not gate delivery; run them after a harness upgrade.

#### Monitoring harness updates

A harness update is noticed within ten minutes (the daemon re-reads `--version` when the executable changes) and produces one `[delivery] … follow-up delivery is off` line. A monitor can respond in one of two ways:

1. **Run the check.** Call `POST /delivery-checks/{agent}` with the host token, then read `GET /delivery-checks` or `/health`. A pass re-enables delivery for that exact version with no restart.
2. **Hand a failure to an agent.** When the check fails, submit a task through the [task API](GENERIC-TASK-INTAKE.md) asking an agent to investigate. Include the agent name, the version, the failed run's `detail`, and the final screen, which the daemon logs after `[delivery] final screen:`. The usual fix is an adapter change for the new protocol, followed by a new check.

## Restoring a user title after an in-terminal resume

For naming, clearing and resuming conversations, see [Session titles in the README](README.md#session-titles). A restored name follows the conversation. Follow-up delivery credentials stay scoped to the original task attempt.
