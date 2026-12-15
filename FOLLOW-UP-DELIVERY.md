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
| Vibe | The launch adapter relays the TUI's existing app-server stream and sends `session/turn/enqueue` for the bound session. | Matching user entry ID and session in `history/entryAdded`. |
| Codex | A private Unix socket connects the original TUI to its app-server. The relay observes the thread ID and submits a literal text turn when idle. | Completed user item carrying the delivery UUID in that thread. |
| Claude Code | A session-scoped hook wakes the conversation and asks Claude to read the pending message using `mcp__switchboard__receive_followup`. The caller's content travels in the tool response. | A matching PostToolUse event verifies the returned content. If the model skips the tool, the receipt stays uncertain. |

Choose `active` for ordinary input or `immediate` for queue priority. Only Pi supports `interrupt: true`, with `mode: "immediate"` and `allowDeliveryInterrupt` on the sender's configured route. Claude requires workspace trust for hooks. Its wake listener rearms on SessionStart or Stop and can wait up to seven days between events.

All four paths have been exercised with real harnesses and local model fixtures. Promptless launches and follow-up turns were verified in the original tmux pane. These adapters use structured harness input and preserve the operator's terminal input.

### Verified versions

The Codex, Vibe and Claude adapters depend on interfaces their harnesses do not promise to keep: Codex's experimental `app-server` and `--remote`, Vibe's launcher and app-server RPC, and Claude's hook and session flags. A host therefore enables one of these adapters only for a harness version that passed the **delivery check**. On any other version, a managed session still launches, but without follow-up delivery. Pi's adapter is an extension on a documented API and is not gated.

A version is verified when it is in the built-in list in `packages/host/src/delivery/versions.ts`, or when the check passed on this host. Results are recorded per adapter and exact version in `delivery-checks.json` beside `host.json`. The file is machine-local and never synced. A failed check on this host overrides the built-in list.

The check runs the installed harness through the real adapter, in a throwaway directory and a private tmux server, against a local fixture. The fixture plays both Switchboard's delivery and MCP endpoints and the harness's model API: Responses for Codex, Messages for Claude, chat completions for Vibe. It hands out one delivery. The check passes only when the model receives the delivered text **and** the adapter acknowledges the matching receipt as `delivered`. It never touches the operator's sessions or harness configuration, and needs no credentials or network. Each run takes a few seconds.

| Adapter | Built-in verified versions |
| --- | --- |
| `codex-v1` | 0.174.0 (manual rehearsal), 0.177.4 (delivery check, 2026-12-15) |
| `claude-v1` | 2.1.340 (manual rehearsal), 2.1.347 (delivery check, 2026-12-15) |
| `vibe-v1` | 3.2.1 (manual rehearsal), 3.2.3 (delivery check, 2026-12-15) |

Add a version here once it has passed the check on one host. Other hosts then enable delivery without running the check. If a built-in version misbehaves on a host anyway, a failed local check overrides the list for that host.

Ways to see and act on the status:

- **`GET /health`** (no auth): each gated agent carries `delivery: { adapter, version, status, verifiedVersions, lastCheck? }`, where `status` is `verified`, `unverified` or `failed`. `deliveryAdapter` is present only when delivery is on.
- **Daemon log**: at startup, every ten minutes, and after each check, the daemon logs a line when an agent's status changes, for example: `[delivery] codex: 0.177.4 is unverified for codex-v1 (verified: 0.174.0); follow-up delivery is off. Check: POST /delivery-checks/codex`.
- **Web client**: a banner lists agents whose delivery is off, with a button that runs the check.
- **`POST /delivery-checks/{agent}`** (host token): starts a check and returns `202` with a run ID. Only one check runs at a time, and a second request returns `409`. **`GET /delivery-checks`** lists recent runs, and the result also appears in `/health`.
- **CLI**: `npm run check:delivery -w @switchboard/host` lists the status. Pass agent names, or `--unverified`, to run checks and record them. The exit status is non-zero if any check fails.

#### Monitoring harness updates (log-monitor)

A harness update is noticed within ten minutes (the daemon re-reads `--version` when the executable changes) and produces one `[delivery] … follow-up delivery is off` line. A monitor can respond in one of two ways:

1. **Run the check.** Call `POST /delivery-checks/{agent}` with the host token, then read `GET /delivery-checks` or `/health`. A pass re-enables delivery for that exact version with no restart.
2. **Hand a failure to an agent.** When the check fails, submit a task through the [task API](GENERIC-TASK-INTAKE.md) asking an agent to investigate. Include the agent name, the version, the failed run's `detail`, and the final screen, which the daemon logs after `[delivery] final screen:`. The usual fix is an adapter change for the new protocol, followed by a new check.

The daemon logs to stdout, which systemd sends to the journal. Log-monitor currently tails files, so it needs either a journal source or the service's output appended to a file (for example `StandardOutput=append:` in the unit).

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

### Codex

New tmux sessions launched with the standard `codex` executable use the verified Codex app-server relay. Manual launches accept the same interactive startup flag pairs as the task launcher (model and profile) and run the relay in observation-only mode. Task launches with `codex-v1` delivery use their existing relay. Both pass the PTY working directory to the TUI so the resume picker can resolve its current workspace.

The relay matches each non-ephemeral thread selection to its successful response and writes the returned thread ID to the private per-PTY observer file. The title map uses `CODEX_HOME` and the thread ID. Resuming a named thread restores its user title on the next sessions read, before any model turn. Clear and fork select separate IDs. Switching away from a managed task still retires follow-up delivery for that task while title observation continues.

The relay runs a private app-server per terminal. Features that require the shared Codex background server, such as addressing a live conversation through `codex queue`, may be unavailable in these terminals. Existing PTYs keep their original launcher. To bind a title from an older Codex PTY, resume the thread in a newly launched observed PTY and set its title once. Direct backends, unverified versions and custom manual commands keep the standard launch path.

#### Investigation on Codex 0.177.4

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

Codex 0.177.4 queues the hook source when it initializes the thread. It distinguishes a fork with a parent from a resume, and a cleared conversation from a fresh startup. The turn runner drains that queue with a turn context. Opening a conversation and submitting its first turn are separate operations, which explains the observed delay. [Thread initialization](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/session.rs#L2362-L2399) · [Turn runner](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/turn.rs#L390-L397)

Two immediate signals were verified on 0.177.4 with the real TUI, a disposable Codex home and a private tmux server.

| Signal | How to reproduce | Result |
| --- | --- | --- |
| Per-TUI app-server connection | Trace the request method and matching successful response in the existing task relay. Open Codex, run `/clear`, resume a saved fixture with `/resume <id>`, then `/fork`. | Startup and clear each returned a fresh `thread/start` ID. Resume returned the saved ID. Fork took the parent ID as input and returned a fresh child ID. The trace contained zero `turn/start` requests. |
| Normal TUI status line | Set `status_line = ["session-id"]` under `[tui]` in the disposable Codex config, launch plain `codex`, and read the footer with `tmux capture-pane`. | The footer showed the full saved UUID on resume and new UUIDs after fork and clear, before any new message. The separate `terminal_title = ["session-id"]` setting shortened the UUID with an ellipsis in `#{pane_title}`. |

### Vibe

On verified Vibe versions, new Switchboard tmux terminals observe the installed TUI's own app-server responses. Manual sessions use the existing Vibe home, including its saved conversations. Managed tasks use their private MCP configuration and session store. Each saved title is keyed to the active Vibe home and native session ID. The relay uses a dedicated app-server process for the terminal, including on installations with experimental shared-server mode enabled.

On Vibe 3.2.3, naming a conversation and selecting `/clear` gives the terminal its fallback title. Choosing the original conversation from `/resume` restores the saved title, including from a second PTY with the same Vibe home. Opening or cancelling the picker leaves the current title in place. `/fork` creates a detached child on this version, so the parent keeps its name. The observer also understands an attached fork, which selects the child's own ID.

The real-TUI check used a private tmux server, a disposable Vibe home and a loopback model fixture. After seeding one conversation, clear and resume reported the expected IDs without another model request. A regression test covers title restoration across PTYs, failed selections, ephemeral sessions and detached forks. Existing terminals acquire the observer on their next launch.

### Other harnesses (not yet bound)

| Harness | Signal | What binding it needs |
| --- | --- | --- |
| Gemini CLI | The installed hook reference lists a SessionStart resume source and a common `session_id` field. | Unverified against a live run. |
| Antigravity and Muse | The CLIs accept an explicit conversation ID at launch. | No post-switch identity event has been found in their interactive TUIs. |

For every harness, re-key on every identity event, not only on resume: `/clear` and `/new` also change the conversation. Treat forked IDs as new conversations. Leave the binding alone when a picker is cancelled. Keep title tracking independent of the task delivery token, which belongs to the original attempt. A shared working directory or similar title is not evidence of the same conversation.

Pi 1.10.0 passed all of these against real sessions. Claude Code 2.1.347 passed all except the cancelled picker, which was not tried. Acceptance for each harness: name a conversation, close the PTY and resume it in a new one. Also name, `/clear` (the title falls back), then `/resume` (the title returns). Also cancel a resume picker (nothing changes).
