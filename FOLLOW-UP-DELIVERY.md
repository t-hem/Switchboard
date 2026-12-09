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

## Harness support

| Harness | How a follow-up reaches the agent | Receipt evidence |
| --- | --- | --- |
| Pi | The managed Pi extension checks for idle state, editor drafts and UI prompts. Authorized immediate requests can steer an active turn. | Matching Pi message-end event. |
| Vibe 3.2.1 | The launch adapter relays the TUI's existing app-server stream and sends `session/turn/enqueue` for the bound session. | Matching user entry ID and session in `history/entryAdded`. |
| Codex 0.174.0 | A private Unix socket connects the original TUI to its app-server. The relay observes the thread ID and submits a literal text turn when idle. | Completed user item carrying the delivery UUID in that thread. |
| Claude Code 2.1.340 | A session-scoped hook wakes the conversation and asks Claude to read the pending message using `mcp__switchboard__receive_followup`. The caller's content travels in the tool response. | A matching PostToolUse event verifies the returned content. If the model skips the tool, the receipt stays uncertain. |

Choose `active` for ordinary input or `immediate` for queue priority. Only Pi supports `interrupt: true`, with `mode: "immediate"` and `allowDeliveryInterrupt` on the sender's configured route. Codex, Claude and Vibe advertise support for the exact versions listed. Claude requires workspace trust for hooks. Its wake listener rearms on SessionStart or Stop and can wait up to seven days between events.

All four paths have been exercised with real harnesses and local model fixtures. Promptless launches and follow-up turns were verified in the original tmux pane. These adapters use structured harness input and preserve the operator's terminal input.
