# Browser acceptance

These drive the **built client in a real Chromium** against **real daemons** — no
mocks, no stubs. They exercise browser interactions end to end.

- `ui.mjs`: setup screen, session
  list, new-session modal, attaching to a terminal, typing into the pty, reflow on
  resize, the desktop scrollbar, collapsing and restoring the sidebar, the key
  handler (Ctrl-Z never reaching the pty; Ctrl-C copying with a selection and
  interrupting without one), and the two-step confirm before a session is killed.
  A live `cat -v` is the witness for the key handler: it keeps echoing only if the
  chord never arrived.

  **Restart the daemon between runs.** A finished run leaves its `clientId` holding
  the claim, and the next run's browser is a different client, so its WebSocket
  upgrade is refused with 403 and every assertion downstream of attaching fails.
  That is the lock working, not a flake.
- `multi-host.mjs`: three daemons on three ports, a live session on each,
  driving all three from one browser, then `SIGKILL`ing the middle one and checking
  the other two stay fully usable while the third is marked offline. Also covers
  reorder persistence and remove-with-confirmation. It starts nothing itself — see
  the runner below.
- `agent-sync.mjs`: the `/config/agents` contract (409 on a stale write,
  `?force=1`, malformed maps refused), drift detection, the diff view, sync-all, the
  copyable install hint, and availability flipping on one host only. Give exactly one
  host a `pathPrepend` pointing at `INSTALL_DIR`; the harness drops a fake executable
  there to stand in for installing the CLI on that machine.
- `claim.mjs`: two independent browser contexts — separate localStorage,
  so genuinely different devices with different client ids — sharing one host. Covers
  takeover, the banner, 403 for a non-claimant at the upgrade, take-back, and that
  the session keeps running with its scrollback intact throughout.
- `mobile.mjs`: a real phone viewport. PWA manifest and icons, service
  worker registration, the full-screen list/terminal split, answering a permission
  prompt with quick-send buttons only, the line-input bar, and the exact bytes each
  quick key emits (asserted against `cat -v`, so `Esc` really is `0x1b` and `↑`
  really is `CSI A`). Needs `prompt`, `raw` and `interruptible` agents — see the
  script header.
- `saved-sessions.mjs` (`npm run accept:saved`): the New session dialog reopening a saved session,
  against its own daemon with the Bridge's sample harness and a production build of the client.
- `display.mjs`: a disposable tmux server, host and Vite server with the real
  TerminalView: history, scrolling, wrapping, taps, drags, desktop clicks, keyboard focus and echo latency. Starts
  everything itself; run `npm run accept:display -w @switchboard/web`.
- `resize-flash.mjs` and `themecheck.mjs`: probes for Pi's resize flash, not pass/fail
  suites (see "Known defects" in [TESTING.md](../../../TESTING.md)).
- `task-views.mjs`: the task pages. Called from the host's `task-launch.mjs` when
  `PUPPETEER_MODULE` is set (see the [host README](../../host/acceptance/README.md#task-launches)).

Puppeteer is deliberately **not** a declared dependency: it downloads its own
Chromium (~150 MB), which is a steep price on every `npm install` for a tool that is
only needed when running these scripts. Install it on demand:

```bash
npm install --no-save --no-package-lock puppeteer
```

## Running it

It needs a daemon and a served client already running, plus that daemon's token:

```bash
export SWITCHBOARD_DIR=/tmp/switchboard-accept     # a throwaway config with a `bash` agent
npm run dev -w @switchboard/host &
npm run build -w @switchboard/web
npx vite preview --port 4173 --host 127.0.0.1 &    # from packages/web

HOST_TOKEN=$(python3 -c "import json;print(json.load(open('$SWITCHBOARD_DIR/host.json'))['token'])") \
HOST_URL=http://127.0.0.1:17788 \
APP_URL=http://127.0.0.1:4173 \
TEST_REPO=$PWD \
OUT_DIR=/tmp \
node packages/web/acceptance/ui.mjs
```

`multi-host.mjs` additionally wants a `HOSTS` env var describing the fleet:

```bash
HOSTS='[{"label":"alpha","url":"http://127.0.0.1:7791","token":"...","pid":1234}, ...]'
```

`pid` is the daemon's process id — the harness kills it to simulate a machine going
down, so resolve it from the listening port (`ss -lptn "sport = :7791"`) rather than
from a shell job id, which would only be the `npx` wrapper.

Screenshots are written to `OUT_DIR`.

## Notes for anyone extending it

- `innerText` reflects CSS `text-transform`, so labels styled `uppercase` come back
  uppercase. Match case-insensitively.
- `click({ clickCount: 3 })` does not reliably clear a controlled React input in
  headless Chrome. Use the `setInput` helper (select-all, delete, type).
- A run deliberately tests a wrong token first, so one `401` in the network log is
  expected.
- Never navigate the page yourself (`page.goBack()`); use the app's own controls.
  `evaluateOnNewDocument` runs on `about:blank` too, where touching `localStorage`
  throws a `SecurityError` that surfaces as a page error and fails later assertions.
- `innerText` does not include the *values* of form inputs. Assert on `el.value`
  through `$$eval` rather than on page text when checking what a field holds.
