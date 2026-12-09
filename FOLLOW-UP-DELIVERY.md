# Follow-up delivery experiments

These are feasibility tests for delivering a second message to the interactive agent already open in a managed tmux pane. Switchboard’s existing HTTP delivery adapter still supports Pi. Each experiment uses a disposable workspace and a private tmux socket. Distinct first and second markers in one model request establish conversation continuity. A marker merely appearing in an editor does not establish submission.

## Claude Code 2.1.340

- [x] Tested Anthropic’s channel protocol with a disposable stdio MCP server advertising `capabilities.experimental["claude/channel"] = {}`. Started the interactive CLI with `--strict-mcp-config --mcp-config <fixture.json> --dangerously-load-development-channels server:proof`. With a local Anthropic-compatible model endpoint and fixture API key, Claude reported that channels were unavailable and ignored the development flag. Native channel delivery remains unverified on the user's account. Anthropic documents account and organization prerequisites and a preview allowlist. [Channels reference](https://code.claude.com/docs/en/channels-reference)
- [x] Verified a terminal fallback. At a visibly idle, empty chat editor, pasted the first marker with tmux and submitted it. After the reply, repeated with a different marker. The local model endpoint received both markers together on the second turn. The original pane displayed both assistant replies.
- Reproduction: load literal UTF-8 text into a private named tmux buffer via stdin, paste it with `tmux -S SOCKET paste-buffer -p -d -b BUFFER -t PANE`, let the TUI process the paste, then submit with `tmux -S SOCKET send-keys -t PANE Enter`. The fixture used a 300 ms delay and simple single-line messages. This demonstrates the happy path. A fixed delay cannot establish readiness for unattended delivery. In particular, Enter can confirm a permission dialog, and a successful paste is insufficient evidence for a delivered receipt.

## Codex CLI 0.174.0

- [x] Verified the native `codex queue` command. Launched the interactive CLI in an isolated `CODEX_HOME` with a local Responses-compatible provider and a first marker. After the first answer, a separate process using the same home ran `codex queue --thread UUID --message SBPROOF_CODEX_QUEUE`. The command returned a queue-message UUID and the target thread UUID. The model's next request contained both the first marker and the queued marker. The original tmux pane displayed the queued message and the second assistant reply. The command worked without `--resume` or terminal keystrokes.
- This run identified the thread from the only rollout in the private fixture home. On a real worker with concurrent sessions, bind the managed attempt to a verified thread UUID. Choosing the newest rollout or matching only by working directory would be ambiguous. A launch-scoped SessionStart hook receiving the session ID is a candidate for a separate binding test. [Codex hooks](https://developers.openai.com/codex/hooks)
- Treat CLI success as enqueue acknowledgement. The fixture independently checked model input and the original chat for consumption. Busy-turn ordering, retry after a lost acknowledgement, and capture of the ID before the first turn remain integration tests.

## Mistral Vibe 3.2.1

- [x] Verified structured follow-up delivery into the **original interactive Rust TUI**. The test ran the installed TUI and its installed `vibe-app-server` in a private tmux session with a local OpenAI-compatible provider. A temporary launch-time stdio relay forwarded their newline-delimited JSON-RPC traffic. It injected one request into the TUI’s **existing** app-server connection. No second Vibe session or terminal input was used for that follow-up.
- To reproduce on 3.2.1, call the installed Python launcher’s `vibe.cli.launcher.exec_rust_cli(argv, app_server_cmd=[...])` with a relay command. Have the relay launch the installed `vibe-app-server` with the original arguments and pass traffic in both directions. The bundled launcher normally selects its own server binary, so simply exporting `VIBE_APP_SERVER_CMD` before invoking the stock wheel’s `vibe` is insufficient. This is a version-specific launcher interface.
- Get the active `sessionId` from the TUI/server exchange. Send the request below with a unique RPC ID, stable idempotency key and user entry ID. Consume the injected request’s response in the relay and forward the normal event stream to the TUI. The test injected into an idle conversation after an initial turn had completed.

```json
{
  "jsonrpc": "2.0",
  "id": "sb-proof",
  "method": "session/turn/enqueue",
  "params": {
    "sessionId": "<active Vibe session UUID>",
    "idempotencyKey": "sb-proof-delivery-1",
    "entries": [{
      "role": "user",
      "entryId": "sb-proof-delivery-1",
      "content": [{"type": "text", "text": "SBPROOF_VIBE_FOLLOWUP"}]
    }]
  }
}
```

- Evidence: the RPC returned `result.queueItemId`. The subsequent `history/entryAdded` event carried the injected entry ID, the user role, the active session ID and a turn ID. The assistant entry carried that same turn ID. The model received the prior and new markers together, and the original TUI displayed the follow-up and its answer. The local fixture needed streaming token usage for Vibe to accept its reply as complete.
- Version comparison: the cached 3.0.3 package also declares `session/turn/enqueue`. Its `exec_rust_cli` accepts only the passthrough argument list; 3.2.1 accepts the explicit app-server command used here. Only 3.2.1 was exercised end to end. Mid-turn steering, recovery of the relay after a crash, and switching conversations inside the TUI were outside this proof.

## Implementation boundary

Pi retains its existing native extension. These experiments establish where a future adapter can deliver a message. For Codex, distinguish queue acceptance from consumption. For Vibe, correlate the user history event with the delivery’s entry ID. For Claude, terminal fallback still needs protection for approvals, partially typed drafts, slash commands and the interval between paste and Enter. Reusing a queue or injecting a second message after an ambiguous acknowledgement needs a separate retry test.

### Implementation checkpoints

- [x] Vibe delivery. New managed sessions on compatible workers use the installed TUI with a session-scoped stdio relay. Switchboard marks a delivery acknowledged only after the server emits its matching user history entry. In an isolated HTTP-to-tmux rehearsal using Vibe 3.2.1, the same delivery key returned one receipt and the original pane showed the second model answer.
- [x] Codex delivery. A private Unix socket connects the original Codex TUI to its own app-server. The relay learns the thread ID from the TUI's startup RPC and submits a literal text turn when idle. A matching completed user item carrying the delivery UUID confirms receipt. Starting or resuming another conversation retires delivery for the attempt. An HTTP-to-tmux test with Codex 0.174.0 verified both markers reached the local Responses endpoint, the second answer appeared in the original pane, and an HTTP retry reused the receipt. Workers advertise the versions exercised here (Codex 0.174.0 and Vibe 3.2.1).
- [x] Claude delivery. Claude Code 2.1.340 accepts a launch-scoped session UUID and an asynchronous wake hook. A fixed wake message asks the model to read the pending follow-up through the read-only `mcp__switchboard__receive_followup` tool. The caller's text travels in the tool response. A matching PostToolUse event confirms the exact content before Switchboard acknowledges the receipt. The local Messages API rehearsal observed the first and second markers together, a second assistant answer in the original pane and one receipt across retries. A model that skips the tool leaves the delivery uncertain. Claude must allow hooks in the workspace. A listener can wait up to seven days between session events and rearms on Stop or SessionStart. [Claude Code hooks](https://code.claude.com/docs/en/hooks)

- [x] Repeated the HTTP-to-tmux test with the initial prompt omitted on Vibe, Codex and Claude. Each original pane received and answered its first prompt through the follow-up endpoint.
