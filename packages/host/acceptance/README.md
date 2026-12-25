# Acceptance harnesses

Run the host unit and integration suite with `npm test`. The scripts below also exercise daemon HTTP and WebSocket routes, real PTYs and rendered terminals.

| Script | Covers | Needs |
|---|---|---|
| `sessions.mjs` | Auth, validation, spawn, input/output, resize, scrollback replay across a disconnect, multiple clients, exit codes, delete | a `bash` agent |
| `orphans.mjs` | Daemon crash → orphan reconciliation → verified kill, and that a clean shutdown leaves nothing behind | a `bash` and a `survivor` agent |
| `real-agent.mjs` | Real Claude Code session, asserting on the *rendered screen* via a headless xterm | `claude` installed |
| `idempotency.mjs` | Generic `idempotencyKey` on `POST /sessions`: duplicate reuses (200, one process), durable/absent keys spawn, invalid key rejected; starts its own daemon | nothing extra |
| `restart.mjs` | Linux persistent sessions across SIGTERM/SIGKILL, crashes, owner/socket loss, offline CLI, and (with `--browser`) real Chromium attach/resize/takeover | tmux 3.2a+ and the owner service setup |
| `direct-regression.mjs` | The direct backend: shutdown ends its sessions and leaves no orphans | built host |

## Running them

`sessions.mjs` and `orphans.mjs` want a throwaway config directory so they never
touch `~/.switchboard`:

```bash
export SWITCHBOARD_DIR=/tmp/switchboard-accept
mkdir -p "$SWITCHBOARD_DIR"
cat > "$SWITCHBOARD_DIR/host.json" <<'JSON'
{ "port": 17788, "token": "test-token", "hostLabel": "accept-test",
  "scrollbackBytes": 65536, "workspaceRoots": ["/home/you"],
  "pathPrepend": [], "env": {} }
JSON
cat > "$SWITCHBOARD_DIR/agents.json" <<'JSON'
{ "updatedAt": 0, "agents": {
  "bash": { "cmd": "bash", "args": ["--norc", "--noprofile", "-i"] },
  "survivor": { "cmd": "bash", "args": ["--norc", "--noprofile", "-c",
    "trap '' HUP; while :; do sleep 1; done"] }
} }
JSON

# sessions.mjs needs the daemon already running; orphans.mjs starts its own.
npm run dev -w @switchboard/host &
TEST_REPO=$PWD node packages/host/acceptance/sessions.mjs
node packages/host/acceptance/orphans.mjs
```

`real-agent.mjs` runs against the **real** `~/.switchboard` config and a daemon
started normally. It only ever sends keystrokes — never Enter — so it makes no model
request.

```bash
npm run dev -w @switchboard/host &
TEST_REPO=$PWD node packages/host/acceptance/real-agent.mjs
```

Set `OUT_DIR` to keep the rendered screen dumps somewhere you can read them.

## Not working since the Bridge

Two scripts still target the pre-Bridge adapters and fail. They need porting before they prove anything:

- `task-launch.mjs` (with `task-clients.mjs`): application launch, deduplication, results and a
  two-daemon restart. Its disposable worker does not enable `bridge.tasks`, so the first launch is
  refused with "No worker offers Bridge task launches for this profile".
- `pi-mcp.mjs`: managed MCP tools on an installed Pi. It imports `harness-mcp.js`, which was removed.

Until then the task path is covered by the host suite (`npm test`), and each harness's launch and
delivery by the adapter checks in the Harness Bridge repository.

## Why assertions are made on the rendered screen

A TUI repaints with cursor addressing, so text you type never appears as a
contiguous run of bytes in the stream — and over a few KB of banner text almost any
lowercase string matches as a subsequence by chance. `real-agent.mjs` therefore feeds
the stream to a headless xterm and asserts on the resulting screen, which is both
honest and exactly what the browser will show.

## Linux persistent-session feasibility

`npm run accept:tmux-spike -w @switchboard/host` requires Linux, tmux 3.2a+,
Node 22 and an accessible systemd user bus. It starts uniquely named temporary user
services and a private tmux socket; it never restarts the production daemon. It checks
real service restarts and removes its own services/resources on completion.
