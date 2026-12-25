# Follow-up delivery

Follow-up prompts reach a running session through its [Harness Bridge](https://github.com/t-hem/harness-bridge) binding. The binding queues a delivery, sends it when the harness can take a turn, and acknowledges it once the conversation shows it. A session without a binding that offers `deliver` refuses deliveries with `409`. That covers an agent no adapter claims, and a host without `bridge.enabled`.

## Managed tasks

Create a task on a worker with Bridge task launches (`bridge.tasks` in its `host.json`), then use the returned task and session IDs. The task's `prompt` is sent as the first delivery. Omit it to send the first turn yourself. See the [task intake and authentication contract](GENERIC-TASK-INTAKE.md).

```http
POST /tasks/{taskId}/sessions/{sessionId}/deliveries
Authorization: Bearer <taskIntakeKey>
X-Switchboard-Source: inventory
Content-Type: application/json

{"mode":"active","content":"Check the revised count.","idempotencyKey":"revision-2"}
```

A 202 response contains the delivery ID. Poll the same URL with `/{deliveryId}` appended. Reusing the same key and payload returns the same receipt. A caller can read its own deliveries. A receiving source can grant other configured sources access through `deliveryCallers`. The controller forwards each delivery to the worker's session route below and records the binding's receipt.

| Receipt | Meaning |
| --- | --- |
| `queued` | Waiting for the harness to accept a turn. |
| `delivered` | The binding observed the message in the conversation. Read the task separately for its result. |
| `failed` | Delivery was refused. The receipt includes the reason. |
| `uncertain` | Sent, and its acknowledgement is outstanding. Poll with the same ID to avoid creating a second turn. |

`interrupt: true` (with `mode: "immediate"` and `allowDeliveryInterrupt` on the sender's route) needs an adapter with `deliver.interrupt`. Other adapters refuse it.

## Operator terminals

Any Bridge session whose adapter offers `deliver`, whether opened from the client or `POST /sessions`, accepts follow-up prompts. Its session reports `"delivery": "bridge-v1"`.

```http
POST /sessions/{sessionId}/deliveries
Authorization: Bearer <host token>
Content-Type: application/json

{"content":"Check the revised count.","idempotencyKey":"revision-2","mode":"immediate"}
```

The response is a `202` receipt in the same shape as a task delivery. Poll `GET /sessions/{sessionId}/deliveries/{deliveryId}`. Subscribers such as Relay can instead deliver over the binding itself, through the daemon's `GET /bridge/sessions/:id` WebSocket, with the host token or `bridge.subscriberToken`. See the [README](README.md#hostjson--machine-local-never-synced).

## Harness support

Each adapter has its own delivery mechanism, delivery check and minimum harness version. See the adapter READMEs in the Harness Bridge repository. A host reports what each agent's adapter offers in `GET /health` (`agents[].bridge`: adapter, installed version, capabilities, and the reasons for any that are missing). An agent whose launcher wraps a harness under another name sets `"adapter"` in `agents.json`, for example `{ "cmd": "claude-2", "adapter": "claude-code" }`.

## Migration from the pre-Bridge adapters

Switchboard's own adapters were removed in December 2026: `codex-v1`, `vibe-v1`, `pi-v1`, `claude-v1`, the title and attention hooks, `delivery-checks.json`, and the `/delivery-checks` and `/task-delivery/*` routes.

- **Hosts.** Enable the Bridge in `host.json` (`"bridge": { "enabled": true, "tasks": true }`). Without it, sessions are plain terminals with no titles, conversation tracking or delivery, and task launches are refused.
- **Task callers.** `initialPrompt` is refused. Send `prompt` in the task request, or send the first delivery yourself. A Pi task's `tools` list still removes every other tool, now through the adapter's tool policy. On other harnesses, `tools` filters the task's MCP servers as before. The `receive_followup` tool is gone.
- **Running sessions.** A terminal launched before the upgrade keeps running, but its old adapter can no longer claim deliveries or report titles. Restart it (or resume its conversation) to move it onto the Bridge.
- **`SWITCHBOARD_DELIVERY_TOKEN`** is no longer set. `/sessions/{id}/deliveries` takes the host token only.

## Restoring a user title after an in-terminal resume

For naming, clearing and resuming conversations, see [Session titles in the README](README.md#session-titles). A restored name follows the conversation as the binding reports it.
