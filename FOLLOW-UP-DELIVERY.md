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

Each harness reports the current conversation into a private per-PTY file under `conversations/`. This covers manual and task-created terminals, and launchers named `claude` or `pi`, or `<harness>-<name>`. The daemon removes the file when the PTY exits, and sweeps leftovers at startup.

- **Claude Code** gets a SessionStart hook, `adapters/session-start-title.mjs claude`, passed through `--settings`. Task launches add the hook to the settings file they already write. The hook records `session_id`, `source` and `CLAUDE_CONFIG_DIR` (the profile). It prints nothing, because SessionStart stdout enters the conversation context.
- **Pi** gets an extension, `adapters/pi-title.mjs`, passed through `--extension`. Task launches load it after their own extension. On `session_start`, it records `ctx.sessionManager.getSessionId()`, the reason, and `PI_CODING_AGENT_DIR` (the profile). Pi emits `session_start` only after a switch succeeds, so a cancelled picker reports nothing.

The daemon reads that file when sessions are listed or read:

- **Same conversation** (Claude `compact`, Pi `reload`, or a repeated report): nothing changes.
- **New conversation ID** (`resume`, Claude `clear`, Pi `new` or `fork`, or `startup` in a new PTY): the PTY's user title becomes the title saved for that conversation. When none is saved, the title is removed, and the launch label or harness title shows through.
- **First report for a PTY that already has a user title**: the title is adopted for that conversation rather than discarded, unless the report is `clear`, `new` or `fork`. Those always begin a different conversation from the one that was named.
- **Rename or clear in Switchboard**: updates the map entry for the PTY's current conversation, as well as the PTY.

A conversation cleared or replaced before its first message cannot be resumed. Profiles keep IDs from separate accounts apart. Two PTYs showing one conversation share one entry. PTYs started before this change have no hook: their titles were backfilled into the map from Claude's `sessions/<pid>.json` records (with process start time verified). A rename made in such a PTY does not update the map until the conversation is resumed in a new PTY.

### Codex (investigated, not bound)

Codex 0.177.4 was tested with the shared hook script (`session-start-title.mjs codex`), injected as `-c hooks.SessionStart=[{hooks=[{type="command",command="\"<node>\" \"<adapters>/session-start-title.mjs\" codex",timeout=10}]}]`. Switchboard no longer injects it. The findings:

- **Trust works once.** Codex shows "Hooks need review" for a hook from the session-flags layer (`/<session-flags>/config.toml`). After the operator trusts it, `config.toml` gains `[hooks.state."/<session-flags>/config.toml:session_start:0:0"]` with a `trusted_hash`. The same definition in later PTYs runs without asking. The hash covers the definition, not the script's contents, so the command line must stay fixed and per-PTY data must arrive in the environment. The hook inherits the PTY environment, including `SWITCHBOARD_TITLE_FILE`. `--dangerously-bypass-hook-trust` would also run every other untrusted hook, so it is not an option.
- **SessionStart is lazy.** It fires when the next turn is submitted, not when the thread is opened or switched. In the TUI:

  | Action | Reported at the time | Reported with the next message |
  | --- | --- | --- |
  | New PTY | no | `startup`, new ID |
  | `/clear` | no | `clear`, new ID |
  | `/resume` (picker) | no | `resume`, the resumed ID |

  The input carries `session_id`, `transcript_path`, `cwd`, `model`, `permission_mode` and `source`. A title would follow the conversation only after the operator sent a message, which is the behaviour the operator test found confusing.
- **Any `-c` override disables the shared background server.** Codex warns at startup: "Running without the shared background server: a command-line configuration override (-c, --enable, or --disable) requires embedded mode." Cross-session features such as `codex queue` likely cannot reach such a PTY. Moving the hook into the user's `$CODEX_HOME/hooks.json` avoids the override. Then the shared server runs the hook in its own environment, so the hook cannot tell which PTY a report belongs to.
- **Open files do not identify the thread.** After `/clear`, the Codex process still holds the previous rollout file open beside the new one. Watching `/proc/<pid>/fd` is also Linux-only.

Leads for an immediate signal, not yet tried:

1. **The app-server protocol.** The task relay (`codex-delivery.mjs`) already sees `thread/start`, `thread/resume` and `thread/fork` from the TUI the moment they happen, with the thread ID in the response. Running manual Codex terminals through a read-only version of that relay would give an immediate, exact signal. The cost is that it depends on the experimental `app-server` and `--remote` interfaces, so it needs the same verified-version gate as delivery.
2. **The shared background server.** In normal mode, the TUI talks to a shared app-server (`~/.codex/app-server-control`). If a second client can subscribe to that server's thread notifications, Switchboard could watch thread switches without injecting anything into the PTY. Mapping a thread to a PTY would still need a key, such as the connection or the TUI process.
3. **A later Codex release** might fire SessionStart eagerly, or add a thread-switch hook. Recheck the hook reference after each Codex update.

### Other harnesses (not yet bound)

| Harness | Signal | What binding it needs |
| --- | --- | --- |
| Vibe 3.2.3 | `session_start` with source `resume` and `session_id`. A pre-opened new session can defer its startup hook until first input. | Task launches replace `VIBE_HOME` with a private copy. Doing this for every manual terminal is invasive and needs a separate design. |
| Gemini CLI | The installed hook reference lists a SessionStart resume source and a common `session_id` field. | Unverified against a live run. |
| Antigravity and Muse | The CLIs accept an explicit conversation ID at launch. | No post-switch identity event has been found in their interactive TUIs. |

For every harness, re-key on every identity event, not only on resume: `/clear` and `/new` also change the conversation. Treat forked IDs as new conversations. Leave the binding alone when a picker is cancelled. Keep title tracking independent of the task delivery token, which belongs to the original attempt. A shared working directory or similar title is not evidence of the same conversation.

Pi 1.10.0 passed all of these against real sessions. Claude Code 2.1.347 passed all except the cancelled picker, which was not tried. Acceptance for each harness: name a conversation, close the PTY and resume it in a new one. Also name, `/clear` (the title falls back), then `/resume` (the title returns). Also cancel a resume picker (nothing changes).
