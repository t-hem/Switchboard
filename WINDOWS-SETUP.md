# Windows setup — for an agent session running on the Windows machine

You are on a **Windows machine** joining a Switchboard fleet. Your job is to get this
machine's **host daemon** built, running and served over the tailnet, then work the
Windows verification checklist and report what breaks.

The Windows daemon hosts interactive sessions through the direct PTY backend. Managed application tasks run on a Linux tmux worker. To connect a Windows host, build the host, expose its HTTP port through Tailscale Serve, and add its HTTPS URL and host token in the web client. Use `tailscale serve status` on the machine serving the web client to find the client URL.

## Rules you must not break

- **Never put an absolute path in `agents.json`.** It is synced verbatim to every
  machine in the fleet, so a path that is right here is wrong everywhere else. If the
  daemon can't find an agent binary, the fix is `pathPrepend` in *this machine's*
  `host.json`. Bare commands only in `agents.json` (`"cmd": "claude"`).
- **Never transmit the token in `host.json`** anywhere except to the operator, who enters
  it in their browser. It is per-machine and never part of any sync payload.
- **Never execute an agent's `install` string.** It is display-only.
- An agent that is configured but not installed is a **normal state**, not a bug.

## 1. Prerequisites

```powershell
winget install OpenJS.NodeJS.LTS       # Node 22+ required
winget install Git.Git
```

**No C++ toolchain is needed.** `node-pty` 1.1.0 ships prebuilt Windows binaries
(`prebuilds/win32-x64`) and its install script tries those before falling back to
node-gyp, so VS Build Tools and Python are not prerequisites — verified on a bare
Windows 10 box, where `npm install` never invoked node-gyp. Only install the ~6GB of
Build Tools if `npm install` actually falls through to a compile.

Neither Node nor Git needs elevation: if this shell is not elevated, portable extracts
under something like `C:\Apps\tools` added to the user PATH work fine.

Verify in a **new** terminal (PATH changes need one):

```powershell
node -v      # must be v22+
git --version
```

Confirm Tailscale is installed, signed in as `<your Tailscale account>`, and that this machine
shows up in `tailscale status`.

**Windows 10 only:** check `winver`. node-pty uses ConPTY, which needs build 1809 or
newer. If this machine has been powered off a long time, install pending Windows
updates first.

## 2. Clone and install

```powershell
git clone https://github.com/t-hem/Switchboard.git
cd Switchboard
npm install
```

`npm install` is the first real test: `node-pty` should install from its prebuilt binary. If
it fails, check the Node version first, then whether it fell back to compiling (see above).
Fix that before going further.

## 3. Start the daemon and check what it found

```powershell
npm run dev:host
```

First run creates `%USERPROFILE%\.switchboard\` with `host.json` and `agents.json`,
and **prints the token once**. Save it — the operator needs it to add this host.

In a second terminal:

```powershell
curl http://localhost:7777/health
```

Expect JSON with `hostLabel`, `platform: "win32"` and an `agents` array:

- `claude` and `codex` should be `available: true` **if** installed here. If they
  aren't, install them — they are what the fleet is being tested with.
- Any other agent showing `available: false` is **expected and correct** if it isn't
  installed here. Don't install it, don't "fix" this.

If `claude` or `codex` reports unavailable but you know it's installed, it's a PATH
problem — npm global installs live under the *active* Node version's bin directory.
Add that directory to `pathPrepend` in `host.json`:

```json
{ "pathPrepend": ["C:\\Users\\<you>\\AppData\\Roaming\\npm"] }
```

Not to `agents.json`. See the rules above.

## 4. Set `host.json`

Edit `%USERPROFILE%\.switchboard\host.json`. Give `hostLabel` something that
identifies this machine in a merged list (`laptop`, `desktop-win10`), and point
`workspaceRoots` at where repos actually live here. **Backslashes must be doubled** —
it's JSON:

```json
{
  "port": 7777,
  "hostLabel": "laptop",
  "workspaceRoots": ["C:\\dev", "C:\\projects"],
  "pathPrepend": [],
  "env": {}
}
```

Leave `token` alone. Restart the daemon, then confirm the directory picker's source:

```powershell
curl -H "Authorization: Bearer <token>" http://localhost:7777/workspaces
```

An empty list means `workspaceRoots` points somewhere that doesn't exist, or holds no
directories containing a `.git`.

## 5. Serve the daemon over HTTPS

The client is served over `https://`, and a page loaded over HTTPS **cannot** reach a
plain `http://` daemon — browsers block it as mixed content with no useful error, and
the symptom is this host silently showing as offline forever.

```powershell
tailscale serve --bg --https=8443 7777
tailscale serve status
```

That yields `https://<machine>.<tailnet>.ts.net:8443`. Report that URL and the token
to the operator so they can add the host.

Nothing goes on `tailscale funnel` — this is tailnet-only.

## 6. Work the Windows checklist

[`TESTING.md`](./TESTING.md) §1 is authoritative and explains *why* each item is
risky. Work it top to bottom and report results item by item:

- [ ] `npm install` installs `node-pty` (prebuilt binary, no compile)
- [ ] Daemon starts; `/health` lists agents and doesn't crash on the missing ones
- [ ] Availability probe finds `.cmd` shims (resolved via `PATHEXT`)
- [ ] **Spawning a `.cmd` agent** — the likely blocker, see below
- [ ] `DELETE /sessions/:id` actually kills it — confirm in Task Manager
- [ ] Ctrl-C reaches the agent through the `cmd.exe` layer rather than being swallowed
- [ ] Orphan recovery: end the daemon from **Task Manager** (not Ctrl-C), restart,
      confirm it reports survivors, then *Kill all* and confirm they are really gone
- [ ] `%USERPROFILE%\.switchboard\sessions.json` holds `win32:<ticks>` per entry
- [ ] Drive-letter paths work — start a session in `C:\...` and confirm the picker

**Test the `.cmd` path deliberately.** If `claude` came from the native Windows
installer it's a real `claude.exe` and skips the risky branch entirely. An
npm-installed `codex` is a `codex.cmd` shim — exactly the untested path. Use it, don't
dodge it.

## When it breaks

The known Windows bugs all have the same shape: an API correct on POSIX and wrong on
Windows. They were found by reading node-pty's source and by two real Windows runs, and
are fixed. `node_modules/node-pty/` is readable and worth reading before you theorise.

Platform-divergent process lifecycle lives in `packages/host/src/platform/` —
`win32.ts`, `posix.ts`, one `ProcessOps` interface, chosen once at load. If a Windows
quirk needs a home, that is the file. A Windows change cannot alter the POSIX path.

Both objects are plain values, so both are driven by `test/platform.test.ts` on any OS,
and `test/escalation.test.ts` drives the kill escalation against fakes that ignore a
kill or throw the way node-pty does. Add a case there for anything new you find — it is
how a Linux machine catches a Windows regression it cannot otherwise reach.

- **"Unable to start terminal process: CreateProcess failed"** on spawn —
  `CreateProcess` cannot execute `.cmd`/`.bat` and node-pty passes the path straight
  to it. `win32Ops.spawnCommand` runs those through `cmd.exe /c`.
- **No output reaches any client, while the daemon looks healthy** — the ConPTY agent
  calls `setEncoding("utf8")` on the conout socket unconditionally, so `encoding: null`
  is ignored and `onData` delivers **strings**, not Buffers. Every chunk then threw
  `chunk.copy is not a function` inside the ring buffer before any subscriber ran.
  `ptybytes.ts#ptyChunkToBytes` normalises it. If you see an attached WebSocket receive
  zero frames while `/health` is fine, this is the shape. Note the residual limit: bytes
  that are not valid UTF-8 were already replaced with U+FFFD inside node-pty, so a child
  writing in the console's OEM codepage can still show mojibake. Not fixable at our
  layer.
- **Kills answer 204 but nothing dies** — node-pty *throws* on Windows if given a
  signal, and its bare `kill()` only kills the pids ConPTY reports attached to the
  console, in a promise it never awaits. The `cmd.exe -> node.exe -> agent.exe` tree
  outlives it: three killed sessions left nine live processes. `win32Ops.killPty` takes
  the tree down with `taskkill /T` first, then releases the pty handle.
- **`sessions.json` missing `processStartTime`** — the PowerShell
  `(Get-Process -Id X).StartTime.Ticks` probe failed. Orphan killing then refuses to
  act, which is safe but means cleanup never works. Don't "fix" it by removing the
  identity check — that check exists because PIDs get recycled and a stale entry would
  kill something unrelated.

## Report back

Give the operator, in one message:

1. This machine's `hostLabel` and its `https://...:8443` URL.
2. The token (they need it to add the host).
3. The checklist above, each item pass/fail, with exact error text for any failure.
4. Anything you changed in `host.json` and why.

Do not commit fixes to `master` without saying what you changed and why — Windows
behaviour is the whole point of this exercise, and a silent workaround hides the
finding.
