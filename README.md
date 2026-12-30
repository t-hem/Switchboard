# Switchboard

A personal control plane for terminal coding agents running across several machines.

Each machine runs a **host daemon** (`packages/host`) that spawns and owns agent CLI
processes (Claude Code, Codex, Vibe, Pi, Gemini CLI, …) in real PTYs. A single static
**web client** (`packages/web`) talks to every daemon at once, shows one merged list of
live sessions across all machines, and lets you attach to any of them from any device
on the tailnet.

The agent processes always run on the machine that owns the repo. Switchboard is
transport and dispatch only.

The **Hosts** tab lists sessions by machine. **Applications** groups managed sessions by the source supplied by the caller. **Tasks** shows task history, results and linked PTYs. Use **Settings → Tasks** to choose which worker runs each source's new tasks and to inspect incoming requests.

External applications submit a harness, model and optional prompt and MCP servers to a managed Linux worker. A successful create returns the task and PTY identifiers. Applications own work selection and retry scheduling. See the [task API](GENERIC-TASK-INTAKE.md) and [follow-up support by harness](FOLLOW-UP-DELIVERY.md).

## Session titles

Use the pencil beside a session in **Hosts** or **Applications** to name it across devices. Switchboard displays your name first, then the caller's explicit API label, then the title detected from the harness. If all three are empty, it shows the generated session label. Clearing your edit in Switchboard removes the saved name for the current conversation. Running a harness's clear command keeps the old name available for resume.

| Harness | Start another conversation | Restore a name |
| --- | --- | --- |
| Claude Code | `/clear` | Select the named conversation in `/resume`. |
| Pi | `/new` | Select the named session in `/resume`. A fork gets its own ID. |
| Codex | `/clear` | Select the original thread in `/resume`. A fork gets its own ID. |
| Vibe | `/clear` or `/new` | Select the original conversation in `/resume`. |

Titles follow the harness conversation across PTYs on the **same host and profile**. The host stores them in `conversation-titles.json` beside `host.json`. Conversations, harness titles and attention come from the session's [Harness Bridge](https://github.com/t-hem/harness-bridge) binding, so they need a host with `bridge.enabled` and an adapter that claims the agent (see `agents[].bridge` in `GET /health`). An agent without one runs as a plain terminal. Its row shows the generated label and any name you give it. A launcher that wraps a harness under another name sets `"adapter"` in its `agents.json` entry, for example `{ "cmd": "claude-2", "adapter": "claude-code" }`.

## Requirements

- **Node 22+.** `node-pty` ships prebuilt binaries for Windows and macOS and falls
  back to compiling, so a C++ toolchain is needed on Linux (`build-essential` +
  `python3`) but **not** on Windows — verified on a bare Windows 10 machine, where
  `npm install` never invoked node-gyp. Only install VS Build Tools if an install
  actually falls through to a compile.
- Agent CLIs are installed per machine. A configured-but-missing agent is a normal
  state — it shows as unavailable rather than breaking startup.

## Quick start

```bash
npm install
npm run dev:host   # daemon on :7777, prints its token on first run
npm run dev:web    # client dev server on :5173
```

```bash
curl http://localhost:7777/health
```

```json
{
  "hostLabel": "thomas-ai-machine",
  "platform": "linux",
  "version": "0.1.0",
  "agents": [{ "name": "claude", "available": true }],
  "sessionCount": 0,
  "sessionBackend": "direct"
}
```

`/health` is the only unauthenticated route — the client uses it to tell
"offline" apart from "reachable but the token is wrong". A host with the Bridge or task intake enabled
reports more: its adapters, each agent's adapter probe (`agents[].bridge`) and whether it takes task launches
(`bridgeTasks`).

## HTTP API

The table below describes host administration calls using the host bearer token. Application task calls use the separate `taskIntakeKey`. Managed harnesses receive attempt-scoped credentials for MCP and delivery. The WebSocket uses the credentials described below.

| Method | Path | Behaviour |
|---|---|---|
| `GET` | `/health` | Host label, platform, version, agent availability, session count. **No auth.** |
| `GET` | `/sessions` | Every session on this host. |
| `POST` | `/sessions` | `{ agent, cwd, cols?, rows?, extraArgs?, label?, idempotencyKey?, resume? }` → spawns a PTY, returns the session. Validates that the agent exists *and is installed here*, and that `cwd` is an existing directory. With an `idempotencyKey`, a repeat returns the existing session (`200`, no second spawn) — including a durable session recovered after a restart. `resume: { conversationId }` reopens that saved harness conversation with the harness's own command (`claude --resume`, `codex resume`, `vibe --resume`, `pi --session`), with no initial prompt, under the agent's own account; `extraArgs` may then hold only startup options. If a running PTY of the same agent already shows that conversation, it is returned (`200`) instead of a second launch. The session's `resume` records what was asked for and `conversation` reports what the harness actually opened. |
| `GET` | `/saved-sessions` | Closed conversations this host can reopen, newest first: `{ conversationId, harness, agent, cwd, name, label?, title?, lastUsedAt }`. One is saved once a turn has run in it in a Bridge session, tasks excepted. Named ones are all kept, and the 50 newest unnamed. Reopen one with `POST /sessions` and `resume`. |
| `GET` | `/sessions/:id` | One session, or 404. |
| `POST` | `/sessions/:id/deliveries` | Queue a follow-up prompt through the session's Bridge binding. Poll `GET /sessions/:id/deliveries/:deliveryId`. See [follow-up delivery](FOLLOW-UP-DELIVERY.md). |
| `PUT` | `/sessions/:id/title` | Set an operator title with `{"title":"Build review"}`. Send `{"title":null}` to clear it. Requires the host administration bearer. |
| `PUT` | `/sessions/:id/attention-request` | `{ id, reason, since }`: the agent needs the operator, so its row flashes orange with the reason (red while a native prompt is open). Relay sends it for `request_attention`. `since` is epoch milliseconds. Repeating an `id` changes nothing, even after a dismissal; a new `id` replaces the request. 409 once the session has exited. |
| `DELETE` | `/sessions/:id/attention-request` | Clears it. Answers 204 when there is none. |
| `POST` | `/sessions/:id/attention-request/dismiss` | `{ id }`: the operator dismissed that request. It stops flashing, and session reads show it with `dismissedAt` until it is cleared or replaced. A dismissal is not an approval; Relay tells the agent so. 409 if that `id` is no longer the open request. |
| `POST` | `/sessions/:id/images` | A PNG, JPEG, GIF or WebP body of up to 20 MB → `{ path }`, the file saved in `~/.switchboard/pasted-images`. The web client sends pasted images here and pastes the path. Files are removed after 7 days, when the next image arrives. |
| `DELETE` | `/sessions/:id` | SIGTERM, then SIGKILL after 3s. Answers 204 immediately; escalation continues in the background. |
| `POST` | `/control/claim` | `{ clientId, clientLabel }` → takes the single-client lock, evicting the previous holder's streams. |
| `GET` | `/workspaces` | Directories one level under `workspaceRoots` that contain a `.git`, cached 60s. |
| `GET` | `/config/agents` | The agents map plus a per-host `availability` block. |
| `PUT` | `/config/agents` | `{ agents, updatedAt }` → validated, written verbatim, re-probed, reloaded in place. 409 if the submitted `updatedAt` is older than the stored one, unless `?force=1`. |
| `GET` | `/orphans` | Processes that outlived a previous daemon run (see below). |
| `POST` | `/orphans/kill` | `{ ids?, force? }` → kills orphans after re-verifying each one's identity. |

The `/bridge/*` routes are described under [Configuration](#hostjson--machine-local-never-synced), and the task and gate routes in the [task API](GENERIC-TASK-INTAKE.md). The client's own `/operator/*` routes are internal.

Both session reads include `titles` with three nullable strings. `user` is the operator override, `external` the explicit launch label, and `harness` the detected terminal or harness title. The client uses that priority, falling back to `label` if all three are null. Older records infer an external label by comparing the stored label to the generated default. Once the host observes the harness conversation, the response also includes `conversation: { harness, profile, id }`. Its `id` identifies the native conversation. Use the top-level session `id` in Switchboard API paths.

### WebSocket

`GET /sessions/:id/stream?token=<token>&clientId=<id>&clientLabel=<label>` — these travel in
the query string because browsers cannot set headers on a `WebSocket`. `clientId` is checked
against the [single-client lock](#one-client-at-a-time).

- **Server → client:** binary frames are raw PTY bytes, forwarded verbatim. Text
  frames are JSON control messages: `{ type: "exit", exitCode }`,
  `{ type: "evicted", reason }` and `{ type: "error", message }`.
- **Client → server:** JSON text frames only — `{ type: "input", data }` and
  `{ type: "resize", cols, rows }`.

On connect the scrollback buffer is replayed as one binary frame before live
streaming begins, so reattaching from another device reconstructs the full screen.
There is no framing protocol on top of the PTY bytes: binary means terminal data,
text means control.

The web client adds `display=snapshot`. On the tmux backend it then receives rendered screen
snapshots as JSON text frames instead of raw bytes; see the
[display contract](LINUX-SESSIONS.md#display-contract).

## Agent config sync

`agents.json` is fleet-wide state stored redundantly on every host, and the **client**
reconciles the agents configuration across hosts. On load and whenever
settings is opened, the client reads `/config/agents` everywhere and compares
`updatedAt`. A mismatch raises a banner naming the host holding the newest map, and
*Review* shows a per-host diff of added, removed and changed agents before anything
is applied. Last-write-wins on the whole map, decided purely by `updatedAt`.

The diff is shown rather than synced silently because a silent last-write-wins can
quietly discard an agent added on another machine.

`updatedAt` is written **verbatim**, never restamped by the receiving daemon — a
synced map has to be identical everywhere, and restamping would make every host
permanently disagree. The client stamps a fresh value when a human edits the map.

Availability is probed per machine and never synced, which is what makes this useful:
add an agent once, sync, and the machines missing the binary show it greyed out with
its `install` string as a copyable command. The gap between "configured" and
"installed" cannot be closed remotely, so it is made visible and one paste wide
instead. Installing the CLI flips it to available without a daemon restart.

For hand edits to `agents.json`, update `updatedAt` and restart the daemon to reload the file. Saving through Settings updates the timestamp and reloads the registry immediately.

## One client at a time

The multi-client problem is defined out of existence rather than solved. Each browser
keeps a stable `clientId` in localStorage and claims every configured host on load
and on window focus. A host has at most one claimant; when the claim moves, the
previous holder's session streams are sent `{ type: "evicted", reason }` and closed,
and a WebSocket upgrade from a non-claimant is refused with 403 before it upgrades.

The evicted device shows a full-width banner naming who took over, with a *Take back*
button that re-claims and reattaches.

**Eviction only severs the view.** Nothing in the claim path touches a pty: sessions
keep running, and the scrollback replayed to whoever attaches next contains
everything both devices did.

Claiming happens on load and on focus — deliberately never on a background
reconnect. A phone waking in a pocket and silently stealing the session from the
desktop you are working at would be worse than the problem the lock solves.

A daemon with no claimant yet lets the first stream in, which takes the claim
implicitly. Refusing until an explicit claim lands would make a freshly started
daemon briefly unusable, and it weakens nothing — a later claim still evicts.

## Orphaned sessions

PTY children generally *survive* a daemon crash, so an unclean exit would otherwise
leave agent processes that are tedious to find by hand. On the direct backend the daemon keeps a ledger at
`~/.switchboard/sessions.json` — `{ id, pid, agent, cwd, startedAt, processStartTime }`
per live session, added on spawn and removed when the process actually exits.

On startup it reads the ledger and reports survivors:

```
2 orphaned session(s) survived a previous run:
  16fWHpckO97tV7cdZqsQy  pid 147218  bash   /home/thomas/myrepo
Nothing was killed. Use the client, or POST /orphans/kill, to clean up.
```

**Nothing is ever killed automatically.** PIDs get recycled, and a stale ledger entry
pointing at a recycled PID would happily kill something unrelated — so every entry
records the process creation time at spawn (`/proc/<pid>/stat` field 22 plus the boot
time on Linux, `(Get-Process -Id X).StartTime.Ticks` on Windows) and that must match
exactly before anything is signalled. An entry that cannot be verified is dropped, not
killed.

This is process bookkeeping, not session history: it holds no scrollback and nothing
about the work. A clean direct-backend shutdown kills its sessions and leaves this
ledger empty. The opt-in Linux tmux backend uses a separate recovery registry and
retains workloads across HTTP shutdown; see LINUX-SESSIONS.md.

## Configuration

Two files in `~/.switchboard/`, both created with defaults on first run.
Set `SWITCHBOARD_DIR` to point somewhere else.

### `host.json` — machine-local, never synced

```json
{
  "port": 7777,
  "token": "<generated on first run, printed to stdout once>",
  "hostLabel": "desktop1",
  "scrollbackBytes": 262144,
  "workspaceRoots": ["C:\\dev", "C:\\projects"],
  "pathPrepend": [],
  "env": {}
}
```

The token is per-host and is never transmitted to another host or included in any
sync payload.

`sandboxes` (optional) defines the sandboxes a task launch may ask for; see
[Run a task in a sandbox](GENERIC-TASK-INTAKE.md#run-a-task-in-a-sandbox).

`pathPrepend` (directories put in front of `PATH`) and `env` (extra environment
variables) define the environment agents are both **probed** and **spawned** with, so
availability can never disagree with what actually launches. They live here, not in
`agents.json`, because they are machine-specific — see the note on `nvm` below.

`bridge` (optional) turns on [Harness Bridge](https://github.com/t-hem/harness-bridge) on this
machine: `{"bridge": {"enabled": true, "tasks": true}}`. The adapters come from the
`harness-bridge` package that Switchboard installs.

- **`enabled`** starts sessions through the adapter that claims the agent's executable, when its
  probe offers `launch`. Switchboard connects to the session's binding as its owner and takes
  conversation, title, attention and follow-up delivery from it. `/health` lists the adapters and,
  per agent, what its adapter's probe reported. An agent no adapter can launch runs as a plain
  terminal.
- **`tasks`** also takes task launches (delivery `bridge-v1`). Without it the worker refuses them
  with `400`, whoever sends them. The controller sends the task's prompt and every follow-up as
  binding deliveries, through the worker's `POST /sessions/:id/deliveries`. MCP servers get the
  task token from the tmux start gate as `SWITCHBOARD_MCP_AUTHORIZATION`, so it never appears in
  argv. A Pi task's `tools` list becomes the adapter's tool policy.
- **`adapterRoots`** adds absolute directories of further adapters.
- **`subscriberToken`** is a narrower credential for the `/bridge/sessions` routes below.

A binding's socket and state live in `$XDG_RUNTIME_DIR/switchboard-bridge-<uid>/` and
`~/.switchboard/bridge/<session>/`. After a restart, the daemon reconnects to the bindings of
sessions tmux kept running. The Bridge has no service or log of its own: Switchboard's side of it
logs to the daemon's journal.

Remote consumers such as Relay reach session bindings through this daemon, never the socket:

- `GET /bridge/sessions` lists interactive Bridge sessions (`source: "switchboard"`) and harnesses
  started directly with an adapter plugin (`source: "self"`): `id`, `adapter`, and where known
  `agent`, `label`, `cwd`, `conversationId`, `title`.
- `GET /bridge/sessions/:id` (WebSocket) carries binding frames, one JSON object per text message.
  The first frame must be `hello` with `role: "subscriber"`; anything else closes with 4003.
  Task (managed) sessions are not offered.

Both take `Authorization: Bearer <token>` (or `?token=`) with the host token or a narrower
`bridge.subscriberToken` (32+ characters) from `host.json`.

With the Bridge enabled, the daemon also keeps conversations active (it replaces Relay's restore
loop, host by host). The catalog lives in `~/.switchboard/keep-active.json` and is never synced:

- `GET /bridge/persistence` lists `{conversationId, harness, agent, cwd, label?, state, detail?,
  sessionId?}` with `state` one of `running`, `restoring`, `waiting`, `failed`.
- `PUT /bridge/persistence/:conversationId` with `{harness, agent, cwd, label?}` adds or updates an
  entry (idempotent; repeating it retries a `failed` entry). `DELETE` stops keeping it active and
  leaves a running session alone. Both need the host token.
- `POST /bridge/persistence/restart` (host token) ends every kept conversation's running session,
  waits for each exit, and resumes it at once in a new one. Use it to move sessions onto new
  adapter code. An entry with no running session is retried. A session whose exit cannot be
  confirmed keeps its entry and is reported as `failed`.

Every 5 seconds (starting 20 seconds after startup, so recovered sessions report their
conversations first) an entry with no running session showing its conversation is resumed. A kept
session that moves to a new conversation (`/clear`, compaction) is followed. Failed restores back
off from 15 seconds to 10 minutes and stop after five attempts. In the web client, the 📌 on a running session
toggles keep active for its conversation; kept conversations that are not running are listed under
their host with their state and reason, and a `failed` one can be retried there. **↻ 📌** in a host's
header (beside **+**) restarts all of that host's pinned sessions; it asks once before acting.

### `agents.json` — fleet-wide, synced between hosts by the client

```json
{
  "updatedAt": 1757635200000,
  "agents": {
    "claude": { "cmd": "claude", "args": [] },
    "pi": { "cmd": "pi", "args": [], "platform": { "win32": { "cmd": "pi.cmd" } } },
    "gemini": { "cmd": "gemini", "args": [], "install": "npm i -g @google/gemini-cli" }
  }
}
```

- Adding an agent is a config edit, never a code change.
- `platform` overrides are merged over the base entry at load time, keyed on
  `process.platform`.
- `install` is display-only. The daemon never executes it.
- `adapter` names the Harness Bridge adapter for a launcher that wraps a harness under another name.
- `display` holds optional `model` and `title` patterns, matched against the rendered scrollback to
  decorate the session row.
- `updatedAt` (epoch ms) is the sole conflict-resolution input for sync.
- Availability is probed per machine by resolving `cmd` against `PATH` (a `which` /
  `where` lookup done in-process, honouring `PATHEXT` on Windows). It is never synced.

## Note on `nvm` and agent visibility

npm global installs live under the *active* Node version's `bin` directory. If the
agent CLIs were installed under Node 20 and the daemon runs under Node 22, the daemon
cannot see them and reports them unavailable. Fix it in that machine's `host.json`:

```json
{ "pathPrepend": ["/home/you/.nvm/versions/node/v20.20.2/bin"] }
```

**Do not fix it by putting an absolute path in `agents.json`.** That file is synced to
every machine in the fleet, so a path that is correct on one is wrong everywhere else.
`agents.json` names bare commands (`"cmd": "claude"`); `host.json` says where this
machine finds them.

## Fleet agent instructions (Relay coordination)

Every harness on every machine carries a short **coordination block** in its *global*
instructions. It tells the agent which machine it is on, its SSH peers, that all three
hosts share Relay (`~/relay`; `who_is_online`, `send_dm`, `post_to_channel`,
`get_unread_messages`), and how to handle shared resources: find the owner and ask
before touching another session's files, processes, ports, disk or GPU. It lives
outside this repo, in each harness's home, so it is easy to forget. This is the list.

| Harness | Global instruction file | Notes |
| --- | --- | --- |
| Claude Code | `~/.claude/CLAUDE.md`; `~/.claude-2/CLAUDE.md` is a **symlink** to it | Each config dir (`CLAUDE_CONFIG_DIR`) reads its own file, but a `~/.claude-2` session started in `~` also loads `~/.claude/CLAUDE.md` as that directory's project `.claude/CLAUDE.md`. Two copies would show the block twice; Claude dedupes the symlink. Edit `~/.claude/CLAUDE.md` only. |
| Codex | `~/.codex/AGENTS.md` | A non-empty `~/.codex/AGENTS.override.md` replaces it; the script writes there instead if one exists. |
| Pi | `~/.pi/agent/APPEND_SYSTEM.md` | A trusted project's `.pi/APPEND_SYSTEM.md` takes precedence. `/reload` in a running session. |
| Vibe | `~/.vibe/AGENTS.md` | Vibe's user-level instructions, read on every start. Deliberately not a custom `--agent` profile: that would need a flag in the synced `agents.json`. |

Installed as of 2026-12-25 on tom-ai-machine and tom-llm-machine (all four harnesses)
and tom-laptop-linux (Claude Code and Codex — Pi and Vibe are not installed there).
Relay itself must be wired into each harness for the block to be useful: the Claude
Code plugin, Codex `config.toml`, Pi `~/.pi/agent/extensions/relay`, and Vibe
`~/.vibe/plugins/relay`.

[`scripts/agent-coordination.sh`](scripts/agent-coordination.sh) holds the wording and
fills in the hostname and peers. It only writes to harness homes that exist and skips
files that already have the block.

```sh
sh scripts/agent-coordination.sh --check                    # what is present / missing here
sh scripts/agent-coordination.sh                            # install where missing
ssh tom@tom-llm-machine 'sh -s -- --check' < scripts/agent-coordination.sh
ssh tom@tom-llm-machine 'sh -s' < scripts/agent-coordination.sh
```

Re-run it whenever:

- **a harness is installed on a machine** (e.g. Pi or Vibe on the laptop),
- **a new Claude config dir or account** is added (add the dir to the script's loop),
- **a new harness** is added to `agents.json` (add its global file to the script and this table),
- **a machine joins or leaves the fleet** (update the hostname/peer list in the script, then
  replace the block everywhere),
- **the wording changes**: delete the old `# Switchboard coordination` block from each file
  above, then run it on every machine.

Running sessions keep the old instructions until they restart.

## Serving it over the tailnet

The client is a static bundle; any host can serve it. `tailscale serve` supplies the
HTTPS origin, which is also what makes the app installable to a phone home screen.

**Every daemon needs to be served over HTTPS too, not just the client.** A page
loaded over `https://` cannot fetch `http://` or open `ws://` — browsers block it as
mixed content, with no useful error. Serving the client over TLS while leaving the
daemons on plain `http://…:7777` produces an app where every host silently shows as
offline.

On **each** machine, expose its daemon:

```bash
tailscale serve --bg --https=8443 7777
# -> https://<machine>.<tailnet>.ts.net:8443
```

On **one** machine, also serve the built client:

```bash
npm run build -w @switchboard/web
tailscale serve --bg --https=443 /absolute/path/to/packages/web/dist
# -> https://<machine>.<tailnet>.ts.net
```

Then open that URL, and add each host as `https://<machine>.<tailnet>.ts.net:8443`
with the token from that machine's `host.json`. WebSockets are proxied as `wss://`
automatically.

`tailscale serve status` shows what is exposed; `tailscale serve reset` removes it.
Nothing here is exposed to the public internet — that would be `tailscale funnel`,
which this does not use.

## Installing to a phone

Open the HTTPS URL and use *Add to Home Screen*. The app then launches standalone,
and the terminal view gets a line-input bar pinned above the keyboard plus quick-send
buttons for `y`, `n`, `Esc`, `Ctrl-C`, `↑`, `↓`, Space, Tab and `Enter` — permission
prompts and menu
selections are the overwhelming majority of phone interactions, and a raw terminal
against a soft keyboard is miserable for both.

The service worker only ever caches this app's own origin. Host responses are never
cached: a stale session list is worse than no session list.

## Status of testing

Use the [verification checklist](TESTING.md) for automated suites and physical-device checks. The [Windows setup guide](WINDOWS-SETUP.md) covers joining a fleet with a direct PTY host.

## Running the daemon from a clean shell

Spawned agents inherit the daemon's environment, so the daemon should be started from
an ordinary shell. Launching it from inside another agent's session leaks that
session's variables into every agent it spawns — a real example seen during testing:

```
⚠ Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker
```

Anything that needs adjusting per machine belongs in `host.json`'s `env` block.

### Running it as a service instead

Better than remembering: have the init system start it, so it comes up at boot with a
clean environment every time and nothing has to be launched by hand. On Linux that is a
**systemd user service**; on Windows, a startup `.bat`.

```bash
systemctl --user status switchboard     # is it up
systemctl --user restart switchboard    # after a git pull
journalctl --user -u switchboard -f     # follow the logs
```

The unit files are **deliberately not in this repo** — they are machine-local, like
`host.json`. Paths, Node version and notification mechanism differ per machine, and a
committed unit would be wrong on every other one. Three things are worth copying
whenever you set this up on a new Linux box:

- **Run the built output, not `npm run dev:host`.** `dev:host` is `tsx watch`, which
  restarts on source changes — on a long-running daemon using the default direct
  backend, that kills every live PTY session the moment a file is edited. (Under the
  opt-in Linux tmux backend a restart only drops the daemon's attachments; the tmux
  server independently owns the agent processes, so they keep running.) Build first
  (about a second), then run `packages/host/dist/index.js`, so a `git pull` also cannot
  leave it quietly serving stale JavaScript.
- **`exec` the daemon** from any wrapper script, so the init system supervises `node`
  itself. Otherwise SIGTERM reaches the wrapper and the daemon's shutdown never runs —
  on the direct backend that shutdown signals each PTY and *awaits* termination; on the
  tmux backend it releases attachments and leaves the independently owned workloads
  running for the next daemon to recover.
- **`KillMode=mixed`.** systemd's default signals the whole cgroup, which kills the
  agent processes out from under the daemon and strands their ledger entries. Only the
  daemon should get the signal; it cleans up its own children.

Starting it through systemd is also what lets an agent session restart the daemon
without contaminating it: systemd is the parent, so none of the calling session's
variables are inherited.

Pair it with an `OnFailure=` unit that writes the journal tail somewhere findable and
raises a desktop notification. A daemon that is simply absent shows up in the client as
a host that is offline, with no reason given.

`scripts/switchboard-chrome-memory.service` is an optional user service for the Linux machine you
open Switchboard on. It logs Chrome's memory use to the journal every hour, with a `WARNING` line when
a process passes 750 MB, to show whether growth is in the Switchboard window or elsewhere in Chrome.

## Testing

```bash
npm test          # host unit and integration tests
npm run typecheck
npm run test:all  # both
```

`npm test` covers the places with real logic to pin: the scrollback ring buffer, the
claim state machine, the ledger's PID-reuse guard, Harness Bridge sessions and deliveries,
keep-active, task intake and dispatch, the per-platform process ops, and the kill
escalation. The last two matter disproportionately, because the Windows code
paths cannot be executed by a Linux machine — they run against plain objects and a fake
`ProcessOps`, so both platforms are exercised from either OS.

Everything else is verified by acceptance harnesses that drive real software rather
than mocks:

- [`packages/host/acceptance/`](./packages/host/acceptance/README.md) — drives a
  running daemon over the same HTTP + WebSocket surface the browser uses, including
  one harness that runs a real Claude Code session and asserts on the rendered screen.
- [`packages/web/acceptance/`](./packages/web/acceptance/README.md) — drives the
  built client in a real Chromium against a real daemon.

## Layout

```
packages/host   Node 22 + TypeScript daemon (Fastify, node-pty)
  src/config.ts       host.json + agents.json loading
  src/env.ts          the one resolved agent environment (probe and spawn share it)
  src/availability.ts in-process which/where
  src/registry.ts     agents map + availability, reloadable in place
  src/ringbuffer.ts   fixed-size scrollback
  src/sessions.ts     PTY lifecycle, subscribers, kill escalation
  src/ledger.ts       orphan bookkeeping with the PID-reuse guard (takes a ProcessOps)
  src/ptybytes.ts     normalise an onData chunk to bytes (Windows hands over strings)
  src/platform/       ProcessOps: spawn argv, kill a pty, kill by pid, process identity
    posix.ts win32.ts   one implementation each, chosen once at load
  src/server.ts       REST + WebSocket
  src/backends/       session backends: direct PTYs, or tmux-held sessions that outlive the daemon
  src/bridge/         Harness Bridge: adapter discovery and probes, the owner connection to each
                      session's binding, the remote proxy for subscribers
  src/persistence.ts  keep-active: reopen pinned conversations, restart all pinned on a host
  src/session-delivery.ts  follow-up prompts to a session through its binding
  src/titles.ts       user titles saved per conversation
  src/tasks/          task intake, routing, dispatch to workers, result MCP, task store
  acceptance/         harnesses for the manual acceptance steps

packages/web    React + Vite + Tailwind static client (xterm.js)
  src/api/client.ts       typed fetch wrappers, per-request timeouts
  src/state/hosts.ts      host registry in localStorage
  src/state/useFleet.ts   parallel polling, one host's failure isolated from the rest
  src/hooks/useTerminal.ts xterm <-> WebSocket binding, reconnect backoff, resize
  src/components/         session list, terminal, modals, banners
  acceptance/             browser-driven acceptance

scripts/agent-coordination.sh   installs the fleet coordination block into each harness's global instructions
```

## Linux session recovery

An opt-in tmux backend, which all three Linux hosts in this fleet use, retains agents across HTTP daemon restarts. It requires
an independently supervised tmux owner and per-session systemd user scopes. See
[LINUX-SESSIONS.md](LINUX-SESSIONS.md) for configuration, display guarantees and offline
recovery.
The default/direct backend and Windows still terminate sessions during shutdown.
