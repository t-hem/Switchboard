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

A user title is stored on the PTY record, so reattaching to that PTY preserves it. Resuming its conversation elsewhere needs a second identity: the harness's own conversation ID. The host keeps a durable map in `conversation-titles.json` beside `host.json`. The map is keyed by harness, profile and native conversation ID. Like the rest of the host directory, it is machine-local and never synced.

### Claude Code and Pi (shipped)

Both harnesses report the current conversation into a private per-PTY file under `conversations/`. This covers manual and task-created terminals, and launchers named `claude`, `pi`, `claude-<name>` or `pi-<name>`. The daemon removes the file when the PTY exits, and sweeps leftovers at startup.

- **Claude Code** gets a SessionStart hook, `adapters/claude-title.mjs`, passed through `--settings`. Task launches add the hook to the settings file they already write. The hook records `session_id`, `source` and `CLAUDE_CONFIG_DIR` (the profile). It prints nothing, because SessionStart stdout enters the conversation context.
- **Pi** gets an extension, `adapters/pi-title.mjs`, passed through `--extension`. Task launches load it after their own extension. On `session_start`, it records `ctx.sessionManager.getSessionId()`, the reason, and `PI_CODING_AGENT_DIR` (the profile). Pi emits `session_start` only after a switch succeeds, so a cancelled picker reports nothing.

The daemon reads that file when sessions are listed or read:

- **Same conversation** (Claude `compact`, Pi `reload`, or a repeated report): nothing changes.
- **New conversation ID** (`resume`, Claude `clear`, Pi `new` or `fork`, or `startup` in a new PTY): the PTY's user title becomes the title saved for that conversation. When none is saved, the title is removed, and the launch label or harness title shows through.
- **First report for a PTY that already has a user title**: the title is adopted for that conversation rather than discarded.
- **Rename or clear in Switchboard**: updates the map entry for the PTY's current conversation, as well as the PTY.

A conversation cleared or replaced before its first message cannot be resumed. Profiles keep IDs from separate accounts apart. Two PTYs showing one conversation share one entry. PTYs started before this change have no hook: their titles were backfilled into the map from Claude's `sessions/<pid>.json` records (with process start time verified). A rename made in such a PTY does not update the map until the conversation is resumed in a new PTY.

### Other harnesses (not yet bound)

| Harness | Signal | What binding it needs |
| --- | --- | --- |
| Codex 0.174.0 | SessionStart includes `session_id` and a resume source. The managed app-server relay also sees `thread/resume`. | `config.toml` holds a `trusted_hash` per hook, so an injected hook may need approval before it runs. Confirm this before shipping. The relay covers only `codex-v1` task launches. |
| Vibe 3.2.3 | `session_start` with source `resume` and `session_id`. A pre-opened new session can defer its startup hook until first input. | Task launches replace `VIBE_HOME` with a private copy. Doing this for every manual terminal is invasive and needs a separate design. |
| Gemini CLI | The installed hook reference lists a SessionStart resume source and a common `session_id` field. | Unverified against a live run. |
| Antigravity and Muse | The CLIs accept an explicit conversation ID at launch. | No post-switch identity event has been found in their interactive TUIs. |

For every harness, re-key on every identity event, not only on resume: `/clear` and `/new` also change the conversation. Treat forked IDs as new conversations. Leave the binding alone when a picker is cancelled. Keep title tracking independent of the task delivery token, which belongs to the original attempt. A shared working directory or similar title is not evidence of the same conversation.

Pi 1.10.0 passed all of these against real sessions. Claude Code 2.1.347 passed all except the cancelled picker, which was not tried. Acceptance for each harness: name a conversation, close the PTY and resume it in a new one. Also name, `/clear` (the title falls back), then `/resume` (the title returns). Also cancel a resume picker (nothing changes).
