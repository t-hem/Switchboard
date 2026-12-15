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

## Restoring a user title after an in-terminal resume

Switchboard currently persists a user title on the PTY record. Reattaching to that PTY preserves the title. Resuming its conversation in a newly opened terminal requires a second identity: the harness's conversation ID. No title binding to that ID ships yet.

| Installed harness inspected | Signal available to a future title observer |
| --- | --- |
| Claude Code 2.1.347 | The SessionStart hook receives `session_id` and source `resume` for an interactive `/resume`. The separately registered `claude-2` launcher reports the same Claude version. Account or configuration profiles should namespace saved IDs. [Claude hook reference](https://code.claude.com/docs/en/hooks) |
| Codex 0.174.0 | The TUI supports `/resume`. SessionStart includes `session_id` and a resume source. The managed app-server relay also sees `thread/resume`; a successful response identifies the selected thread. Manual launches need their own observer. [Interactive commands](https://learn.chatgpt.com/docs/developer-commands?surface=cli) and [hook reference](https://developers.openai.com/codex/hooks) |
| Pi 1.10.0 | The installed extension reference documents `session_start` with reason `resume` after a successful switch. Read `ctx.sessionManager.getSessionId()` from the new context. The pre-switch event precedes a potentially cancelled operation. |
| Vibe 3.2.3 | The installed Vibe hook reference documents `session_start` with source `resume` and payload field `session_id`. Its app-server also exposes a structured session resume. A pre-opened new session can defer its startup hook until first input. |
| Gemini CLI | The installed hook reference lists a SessionStart resume source and a common `session_id` field. |
| Antigravity and Muse | The installed CLIs accept an explicit conversation ID or session reference at launch. A reliable post-switch identity event inside their interactive TUIs remains unverified. |

For implementation, keep a durable user-title map on the host keyed by harness, profile and native conversation ID. Attach a title observer to manual and task-created terminals. On a confirmed switch, look up the new ID and discard the previous conversation's displayed override. A fresh or unnamed conversation uses the normal external/harness fallback. Treat forked IDs separately and leave the binding alone when a picker is cancelled. Keep title tracking independent of the task delivery token, which belongs to the original attempt. An existing PTY with a user title needs a confirmed native ID before its title can be carried into another PTY. A shared working directory or similar title is insufficient evidence.

This is a feasibility review of the installed interfaces and documentation. A two-PTY close-and-resume rehearsal per harness remains the acceptance test for implementation.
