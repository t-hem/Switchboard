# TODO

## Low-priority display defects

- **Desktop resize/zoom reformatting delay (2026-09-16):** Desktop formatting
  settles correctly, but initially looks narrow/mobile-like and visibly lags after
  resizing or desktop browser zoom. User clarified that the resize delay is not
  present on the phone. Potential contributors in the shared display path: the
  client's 150 ms resize debounce, up to 100 ms of host snapshot batching, and the
  application's resize/redraw plus capture/render time; these do not yet explain
  the desktop/phone difference. Initial attachment also waits for a capture matching
  the new geometry. User prefers preserving working
  typing, scrolling, and wrapping over aggressive timing changes. Revisit with
  measured resize-to-paint latency and regression checks before optimizing.

---

## Terminal session list

- Show the current model in a session row where the harness exposes it reliably. A session can change models after launch. The row already shows `model` when an `agents.json` display pattern matches. A Bridge binding can report it too (the Claude Code adapter does, following `/model`), but `bridge/owner.ts` does not read it yet.

## Low priority — hand-edited `agents.json` is not picked up

`loadAgentsConfig()` runs once when the registry is constructed at startup; the only
reload is inside the `PUT /config/agents` handler. Nothing watches the file, so editing
it by hand does nothing visible until a daemon restart or a save through Settings.

- Workaround today: restart the daemon, or bump `updatedAt` and save via Settings.
- Fix: watch the file (debounced), validate with `parseAgentsPayload`, reload in place
  on success, log and keep the previous map on failure. A bad hand-edit must never take
  the daemon's agent list down.
