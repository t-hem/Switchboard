# Known defects

Real but low-priority defects, kept out of `TODO.md` (planned work) and
`TESTING.md` (verification state). Each entry records what was observed, the
working theory, and what would confirm it. An entry is deleted when its defect
is fixed — fixed history belongs in the commit that fixed it.

## Scrollbar artifacts on full-screen TUI sessions

**Seen 2026-10-06** on a vibe session in the desktop browser, after scroll-wheel
reporting was restored (mouse-mode replay). Screenshot: `Vibe_Scrollbar_Issue.png`
in the repo root (gitignored — operator reference only).

Pixel analysis of the screenshot (right edge, `x` 561–573, near the bottom):

| y range | Appearance |
|---|---|
| 416–434 | rounded pill, light gray `rgb(170,170,170)`, ~19px tall |
| 458–472 | square block, mid gray `rgb(95,95,95)`, ~14px tall |
| 472–480 | rounded pill, pure white `rgb(255,255,255)`, ~9px tall |

The odd part: an alt-screen session should draw **no scrollbar at all** —
neither `TerminalScrollbar` (self-hides when `scrollHeight - clientHeight <= 1`)
nor xterm's native one (the alternate buffer has no scroll range). The light
and mid grays are close to the custom thumb's `bg-neutral-600` /
`active:bg-neutral-400` but match neither exactly; the white pill matches
nothing in the client and may be Chrome's default scrollbar thumb.

Working theory: at least two of {custom thumb, Chrome's default viewport
scrollbar, a stale unremoved thumb} are rendering simultaneously from metrics
that briefly had scroll range (session start, before the TUI switches to the
alternate screen) and were not cleaned up when the range collapsed.

Confirm by: reproducing with the Elements panel open — check whether
`.xterm-viewport` retains a native scrollbar and whether
`[data-testid="terminal-scrollbar-thumb"]` is in the DOM while the session is
in the alternate screen, and what `metrics` the component holds at that point.

## Screenshot-overlay hover types `^d` into sessions

**Seen 2026-10-06** (operator report, not reproduced): hovering the terminal
with the Gyazo capture overlay open sends repeated `^d` (Ctrl+D — the
composers' delete-right binding) into the session.

Appeared after mouse-mode replay shipped, so the leading suspect is an
interaction with mouse reporting: an overlay window stealing focus may push
the browser through synthetic key events, or motion reports may reach the
application in a moment it does not expect them (Textual toggles mouse
reporting off on blur). Unverified either way.

Confirm by: reproducing with the browser console and the daemon logs open —
if `^d` appears, `term.onData` logged from the browser shows which events
xterm produced; if nothing was sent, the bytes were synthesized elsewhere.

## Vibe starts with `>|tmux 3.6` typed into its prompt

**Seen 2026-12-21** on tom-ai-machine, when Relay's Keep active restored a Vibe
session through `POST /sessions` (Vibe 3.2.7, tmux 3.6, no browser attached at
launch). The text sat in Vibe's prompt box; it was never submitted, and the
operator deleted it. It is not Relay-specific: a throwaway daemon reproduced it
on every Vibe launch through `POST /sessions` with no browser attached, with
`resume` and without (`{agent: "vibe", cwd, cols: 160, rows: 45}`). Whether
launches from the web UI with a browser attached show it too is unverified.

The text is the tail of tmux's reply to XTVERSION (`ESC [ > q`), which is
`ESC P >|tmux 3.6 ESC \`. Vibe asks at startup and normally consumes the reply;
here it reached the input box as typed keys, with the `ESC P` prefix eaten.

Ruled out:

- **The bytes the terminal delivers.** A probe agent (a Python script that sends
  `ESC [ > q`, `ESC [ > c`, `OSC 11 ?` and `ESC [ c` in raw mode and records
  stdin for 6 s) received the same bytes in a daemon-launched PTY as in plain
  tmux: `ESC P >|tmux 3.6 ESC \`, `ESC [ > 84;0;0 c`, `ESC [ ? 1;2;4 c`. The
  daemon adds and answers nothing. (`TmuxQueryFilter` from `dadab6b` covers a
  different reply: xterm.js answering the *client's* attach queries.)
- **Plain Vibe in tmux.** No leak in a private tmux with `-f /dev/null` or with
  `tmux-owner.conf`; with `TMUX` unset and `TERM=xterm-256color`, as daemon PTYs
  have it; with a non-answering client attached through `script`; or with the
  window resized from 80×24 to 160×45 0.3, 1 or 2 s into startup.
- **`vibe --resume`.** Plain tmux stays clean when resuming, too.
- **The old adapter alone.** Switchboard's own Vibe adapter of the time, run observe-only in
  plain tmux with no `SWITCHBOARD_*` environment, stayed clean.

**Not rechecked since 2026-12-23**, when Harness Bridge replaced that adapter, so the launch
described below no longer exists. First see whether the text still appears. If it does not,
delete this entry.

Working theory at the time: the remaining difference was the daemon's Vibe launch itself:
`vibe_delivery.py --session` with the PTY's delivery environment
(`SWITCHBOARD_SESSION_ID`, `SWITCHBOARD_DELIVERY_*`, `SWITCHBOARD_TITLE_FILE`,
`VIBE_INVOCATION_BIN`) under the systemd scope. Something there delayed or
split Vibe's startup so it stopped waiting for the XTVERSION reply before tmux
answered, and the late reply was then parsed as keystrokes.

Confirm by: copying the argv and environment of a daemon-launched Vibe (from
`/proc/<pid>/cmdline` and `environ`) into a plain tmux pane, then removing what the
Bridge launch adds one piece at a time and checking the prompt line with `tmux capture-pane` after 10 s.
