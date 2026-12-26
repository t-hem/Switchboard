import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";

import { api, probeStreamAccess, streamUrl } from "../api/client.ts";
import type { HostEntry } from "../types.ts";
import { sgrWheelReports, TerminalSnapshots, wheelNotches, type TerminalSnapshot } from "./terminalSnapshots.ts";

export type ConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "exited"
  | "evicted"
  /** Another client holds this host's lock; retrying cannot help. */
  | "locked"
  | "gone";

const RESIZE_DEBOUNCE_MS = 150;
/**
 * A line's Enter is held back at least this long, and at most this long, after the
 * line itself — see `sendLine`.
 */
const ENTER_MIN_GAP_MS = 40;
const ENTER_MAX_WAIT_MS = 250;
/** How long Ctrl-Shift-V's paste event has to bring something before the clipboard is read. */
const PLAIN_PASTE_WAIT_MS = 150;
const BACKOFF_START_MS = 500;
const BACKOFF_MAX_MS = 30_000;
/**
 * Typing-stall diagnostics (2026-10): every keystroke stamps a clock when it
 * leaves for the host, and the first frame back measures the gap — the latency
 * the user actually feels, end to end. Spikes land in the browser console to
 * compare against the host daemon's `[lag]` lines at the same moment.
 *
 * The upper bound is a heuristic, not a measurement: an agent that shows
 * nothing for seconds after Enter is thinking, not stalling, and must not be
 * reported as lag.
 */
const INPUT_LAG_WARN_MS = 300;
const INPUT_LAG_MAX_MS = 2000;

export type TerminalHandle = {
  state: ConnectionState;
  exitCode: number | null;
  evictedBy: string | null;
  lockedBy: string | null;
  /** Send text to the pty — used by the mobile line-input bar and quick keys. */
  send: (data: string) => void;
  /** Send a composed line and submit it. See the implementation for why it is not
   *  simply `send(line + "\r")`. */
  sendLine: (line: string) => void;
  reconnect: () => void;
  /** What is happening to a pasted image, while there is something to say. */
  pasteNotice: string | null;
  /** Put the keyboard in the terminal. */
  focus: () => void;
  /** False while the viewport is scrolled up, so the live view can be offered back. */
  atBottom: boolean;
  scrollToBottom: () => void;
  /** xterm's scrollable element, once it exists — what TerminalScrollbar drives. */
  viewport: HTMLElement | null;
};

/**
 * Binds an xterm instance to a session's WebSocket.
 *
 * On every (re)connect the daemon replays the scrollback buffer, so the terminal is
 * reset first: without that, a reconnect would paint the history a second time
 * underneath the previous copy.
 */
export type TerminalOptions = {
  entry: HostEntry | null;
  sessionId: string | null;
  container: React.RefObject<HTMLDivElement | null>;
  clientId: string;
  clientLabel: string;
  onEvicted?: (reason: string) => void;
};

export function useTerminal({
  entry,
  sessionId,
  container,
  clientId,
  clientLabel,
  onEvicted,
}: TerminalOptions): TerminalHandle {
  const [state, setState] = useState<ConnectionState>("connecting");
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [evictedBy, setEvictedBy] = useState<string | null>(null);
  const [lockedBy, setLockedBy] = useState<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  // State, not a ref: the scrollbar renders nothing until this exists, and xterm
  // only creates it inside the effect below — after any child has already mounted.
  const [viewport, setViewport] = useState<HTMLElement | null>(null);

  // Mirrors `atBottom` so the per-render check can bail without touching state.
  const atBottomRef = useRef(true);
  const termRef = useRef<Terminal | null>(null);
  const snapshotsRef = useRef<TerminalSnapshots | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const backoffRef = useRef(BACKOFF_START_MS);
  const retryTimerRef = useRef<number | null>(null);
  const closedRef = useRef(false);
  // A ref in a dependency array never re-triggers the effect, so the manual
  // reconnect has to be real state.
  const [reconnectNonce, setReconnectNonce] = useState(0);
  // Held in a ref so the connection effect never re-runs just because the parent
  // passed a fresh callback.
  const onEvictedRef = useRef(onEvicted);
  onEvictedRef.current = onEvicted;

  // Callbacks waiting for the next output frame. Only `sendLine` uses this, to learn
  // that the agent has actually read what it was sent.
  const outputWaitersRef = useRef<(() => void)[]>([]);

  // Set when a keystroke leaves for the host, cleared by the first frame back.
  // See INPUT_LAG_WARN_MS above for how this becomes a diagnostic.
  const lastInputAtRef = useRef(0);

  const send = useCallback((data: string) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      lastInputAtRef.current = performance.now();
      socket.send(JSON.stringify({ type: "input", data }));
    }
  }, []);

  /**
   * Send a composed line, then submit it.
   *
   * `send(line + "\r")` does not work: it reaches the pty as one read, and a TUI that
   * reads stdin in bursts — Ink-based prompts, Claude Code's composer among them —
   * treats a multi-character read as *pasted* text and inserts the CR as a newline
   * instead of submitting. The line lands in the composer and sits there.
   *
   * Sending the Enter on a fixed 20ms timer was the first fix, and it is racy: the
   * two writes only land in separate reads if the agent happens to be scheduled in
   * between. A busy agent — mid-render, mid-turn — reads both out of the pty buffer
   * at once, and the paste is back. It survived a whole session and then failed.
   *
   * So rather than guess, wait for evidence: the agent producing output is proof it
   * has read what it was sent, since that output *is* its redraw. The floor stops
   * output that was already in flight from being mistaken for that redraw, and the
   * cap covers an agent that redraws nothing at all.
   */
  const sendLine = useCallback(
    (line: string) => {
      if (!line) {
        send("\r");
        return;
      }
      send(line);
      let fired = false;
      const fire = (): void => {
        if (fired) return;
        fired = true;
        send("\r");
      };
      window.setTimeout(() => {
        if (!fired) outputWaitersRef.current.push(fire);
      }, ENTER_MIN_GAP_MS);
      window.setTimeout(fire, ENTER_MAX_WAIT_MS);
    },
    [send],
  );

  const scrollToBottom = useCallback(() => {
    snapshotsRef.current?.latest();
    termRef.current?.scrollToBottom();
  }, []);

  const focus = useCallback(() => termRef.current?.focus(), []);

  const reconnect = useCallback(() => {
    backoffRef.current = BACKOFF_START_MS;
    setEvictedBy(null);
    setLockedBy(null);
    setReconnectNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    const host = container.current;
    if (!host || !entry || !sessionId) return;
    let disposed = false;

    closedRef.current = false;
    setState("connecting");
    setExitCode(null);
    setLockedBy(null);
    atBottomRef.current = true;
    setAtBottom(true);

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 13,
      scrollback: 50000,
      allowProposedApi: true,
      theme: { background: "#0b0d10", foreground: "#e6e8eb", cursor: "#e6e8eb" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;

    /**
     * Clipboard keys, and one key that must never reach the pty.
     *
     * xterm sends every Ctrl chord straight through as a control byte, which is
     * correct for a terminal and wrong for the three chords that are muscle memory
     * everywhere else. Returning false tells xterm not to handle the event, so
     * nothing is written to the pty.
     *
     * Ctrl-C keeps both meanings, the way Windows Terminal and VS Code resolve it:
     * with a selection it copies, without one it is still an interrupt. That split
     * matters — interrupting an agent mid-turn is the single most used key here.
     *
     * Ctrl-V is the browser's paste, not ^V. A harness answers ^V by reading the
     * clipboard of the machine it runs on, which is not the one the operator copied
     * on. Text then goes through xterm's own paste, and images through `onPaste`.
     *
     * Ctrl-A is deliberately NOT handled. Selecting the terminal buffer with
     * `selectAll()` does not match what the chord does everywhere else in a browser:
     * the handler only runs when the terminal has focus, so the same key selected
     * the whole page the rest of the time, which is worse than either behaviour
     * alone. Left alone it sends ^A — readline's beginning-of-line, the terminal's
     * own meaning — and still selects the page when focus is elsewhere. Tried and
     * reverted 2026-09-15; drag-select plus Ctrl-C is the path that works.
     *
     * Ctrl-Z is swallowed outright. A session runs the agent directly with no shell,
     * so SIGTSTP suspends it with no job control anywhere to resume it — `fg` goes
     * to a stopped process that is not reading. The session is simply lost, which is
     * exactly what happened on 2026-09-15. There is no useful meaning to give it.
     */
    let plainPaste: number | undefined;
    term.attachCustomKeyEventHandler((event: KeyboardEvent): boolean => {
      if (event.type !== "keydown") return true;
      if (!event.ctrlKey && !event.metaKey) return true;
      const key = event.key.toLowerCase();

      if (key === "c" && term.hasSelection()) {
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => {
          /* clipboard refused; the selection is still there to copy by hand */
        });
        event.preventDefault();
        return false;
      }
      // No preventDefault: the browser's own paste event is the point.
      if (key === "v" && !event.altKey) {
        if (event.shiftKey) plainPaste = window.setTimeout(readClipboardImages, PLAIN_PASTE_WAIT_MS);
        return false;
      }
      if (key === "z" && !event.shiftKey) {
        event.preventDefault();
        return false;
      }
      return true;
    });

    /**
     * Images on the clipboard: saved on the session's host, then pasted as the path
     * of that file, which harnesses attach like a file dropped on their terminal.
     * Anything that also has text is a text paste, as from a spreadsheet or a page.
     * Captured on the way down, before xterm's own listener on its textarea.
     *
     * Ctrl-Shift-V is a plain-text paste, for which Chrome offers no image. If it
     * brings nothing, the clipboard is read directly. The browser may ask first,
     * which is why Ctrl-V does not go this way.
     */
    let noticeTimer: number | null = null;
    const notice = (text: string | null, forMs?: number): void => {
      if (disposed) return;
      if (noticeTimer !== null) window.clearTimeout(noticeTimer);
      noticeTimer = forMs === undefined ? null : window.setTimeout(() => setPasteNotice(null), forMs);
      setPasteNotice(text);
    };
    const pasteImages = async (images: Blob[]): Promise<void> => {
      notice("Sending the image…");
      try {
        for (const image of images) {
          const { path } = await api.uploadImage(entry, sessionId, image);
          if (disposed) return;
          term.paste(path);
        }
        notice(null);
      } catch (err) {
        notice(`Could not paste the image: ${err instanceof Error ? err.message : "upload failed"}`, 8000);
      }
    };
    const onPaste = (event: ClipboardEvent): void => {
      const data = event.clipboardData;
      const text = data?.getData("text/plain");
      const images = [...(data?.files ?? [])].filter((file) => file.type.startsWith("image/"));
      if (text || images.length > 0) window.clearTimeout(plainPaste);
      if (text || images.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      void pasteImages(images);
    };
    const readClipboardImages = async (): Promise<void> => {
      try {
        const images: Blob[] = [];
        for (const item of (await navigator.clipboard?.read?.()) ?? []) {
          const type = item.types.find((t) => t.startsWith("image/"));
          if (type && !item.types.includes("text/plain")) images.push(await item.getType(type));
        }
        if (images.length > 0 && !disposed) await pasteImages(images);
      } catch {
        notice("The browser did not allow reading the clipboard. Ctrl+V pastes images without asking.", 8000);
      }
    };
    host.addEventListener("paste", onPaste, true);

    /**
     * Give touch scrolling back to the browser.
     *
     * xterm binds `touchstart`/`touchmove` to the `.xterm` root — an *ancestor* of
     * the viewport — with `{passive: false}`, and preventDefault()s any move its own
     * 1:1 drag handled. Stopping the events at `.xterm-viewport`, which is where
     * they now land (see the `pointer-events` rule in index.css), means they never
     * reach that listener, so the browser scrolls the element itself with the
     * momentum and fling it would give any other scrollable div.
     *
     * Nothing else is needed to keep xterm in step: the viewport also registers a
     * plain `scroll` listener that syncs the buffer from `scrollTop`, so native
     * scrolling already drives it correctly.
     */
    const viewportElement = host.querySelector<HTMLElement>(".xterm-viewport");
    const stopTouch = (event: Event): void => event.stopPropagation();
    viewportElement?.addEventListener("touchstart", stopTouch);
    viewportElement?.addEventListener("touchmove", stopTouch);
    setViewport(viewportElement);

    // Scrolled up, there is no way back to the live view on a phone — no End key,
    // and output keeps arriving below. `onRender` covers new output pushing the
    // baseline down; `onScroll` covers the user moving the viewport.
    const syncAtBottom = (): void => {
      const buffer = term.buffer.active;
      const next = buffer.viewportY >= buffer.baseY;
      if (next === atBottomRef.current) return;
      atBottomRef.current = next;
      setAtBottom(next);
    };
    const snapshots = new TerminalSnapshots(term, syncAtBottom);
    snapshotsRef.current = snapshots;
    const scrollSub = term.onScroll(() => { snapshots.scrolled(); syncAtBottom(); });
    const renderSub = term.onRender(() => { snapshots.scrolled(); syncAtBottom(); });

    /**
     * A touch on a phone is the whole mouse: a drag is the wheel, a tap is a
     * click. Both are synthesized from the touch events, not the compatibility
     * mouse events the browser fires after a touch.
     *
     * When an application has the mouse and the terminal is a full-screen TUI,
     * there is nothing client-side to scroll — so a drag is handed to the
     * application as wheel notches, one per row travelled, and the app scrolls
     * its own transcript. Finger up means "toward the bottom", exactly as a
     * wheel notch down does on a desktop, and the report carries the finger's
     * position because that is how wheel-aware TUIs pick which region scrolls.
     *
     * A tap cannot go through the browser's mouse events: this drag owns the
     * gesture from its first move (see onDragMove), and a touch whose moves
     * were cancelled is one some browsers never fire compatibility mouse
     * events for — the tap would silently die. So the tap is composed from
     * touchend directly. The mouse events are still ignored for a beat after
     * any touch ends, so a browser that fires them anyway cannot turn one tap
     * into a double click (found 2026-10-11, Android Firefox report after the
     * drag-ownership fix).
     *
     * A drag must not fire on a tap, either: the first wheel notch waits for
     * two rows of travel. One row of settle-jitter on an aimed tap used to
     * emit a notch first, which scrolled the transcript under the finger, and
     * the click then landed a notch-step below the row the user was aiming at
     * (reproduced 2026-10-11 against vibe: the click missed the toggle it was
     * aimed at). Below the slop a touch is a tap and only the click is sent.
     *
     * SGR encoding only: that is the encoding the session negotiated, and
     * guessing a legacy one risks writing garbage into a program that cannot
     * parse it. Sessions without mouse reporting are untouched — the native
     * scroll below keeps owning the drag for them, and taps forward nothing.
     */
    const DRAG_SLOP_ROWS = 2;
    const TAP_MAX_MS = 500;
    let dragScroll: { y: number; accum: number; travel: number; notches: number; at: number } | null = null;
    let lastTouchEndedAt = -Infinity;
    const dragToWheel = (): boolean =>
      term.buffer.active.type === "alternate" && snapshots.mouseModes.includes(1006);
    /** The grid cell under a client position, clamped onto the grid — the
     * coordinates every synthesized report carries. */
    const cellAt = (clientX: number, clientY: number, rowHeight: number): { col: number; row: number } => {
      const rect = viewportElement!.getBoundingClientRect();
      return {
        col: Math.min(term.cols, Math.max(1, 1 + Math.floor((clientX - rect.left) / (rect.width / term.cols)))),
        row: Math.min(term.rows, Math.max(1, 1 + Math.floor((clientY - rect.top) / rowHeight))),
      };
    };
    const onDragStart = (event: TouchEvent): void => {
      if (event.touches.length > 1 || !dragToWheel()) return;
      const touch = event.touches[0]!;
      dragScroll = { y: touch.clientY, accum: 0, travel: 0, notches: 0, at: performance.now() };
    };
    const onDragMove = (event: TouchEvent): void => {
      const state = dragScroll;
      if (!state || event.touches.length > 1 || !dragToWheel()) {
        dragScroll = null;
        return;
      }
      // Cancel the gesture from the very first move, before a full row has been
      // travelled. iOS Safari decides on that first touchmove whether a touch
      // is a scroll; a move it sees go uncancelled makes it claim the gesture,
      // send touchcancel and stop delivering moves entirely — so the drag died
      // before its first notch, and with no client-side scroll range in the
      // alternate buffer nothing scrolled at all (found 2026-10-11, handset
      // report after the drag bridge shipped; the bridge had only ever been
      // exercised in desktop Chromium, which delivers every move regardless).
      // There is also nothing scrollable here to leave to the browser: the
      // overscroll bounce would only fight the app's repaint.
      event.preventDefault();
      const touch = event.touches[0]!;
      const rowHeight = viewportElement!.clientHeight / term.rows;
      if (rowHeight <= 0) return;
      const delta = (state.y - touch.clientY) / rowHeight;
      state.accum += delta;
      state.travel += Math.abs(delta);
      state.y = touch.clientY;
      // The slop: no notch until the touch has travelled two rows. A tap that
      // settles a row of jitter must not scroll the transcript under the finger
      // before its click is sent.
      if (state.travel < DRAG_SLOP_ROWS) return;
      const notches = Math.trunc(state.accum);
      state.accum -= notches;
      if (notches === 0) return;
      state.notches += Math.abs(notches);
      const cell = cellAt(touch.clientX, touch.clientY, rowHeight);
      send(sgrWheelReports(notches, cell.col, cell.row));
    };
    const onDragEnd = (event: TouchEvent): void => {
      const state = dragScroll;
      dragScroll = null;
      if (!state) return;
      lastTouchEndedAt = performance.now();
      // A tap: a single finger, no scroll ever fired, no slop crossed, lifted
      // promptly — press and release at the lift position, exactly the pair
      // the mouse path sends for a desktop click.
      if (!dragToWheel()) return;
      if (state.notches !== 0 || state.travel >= DRAG_SLOP_ROWS) return;
      if (performance.now() - state.at > TAP_MAX_MS) return;
      const touch = event.changedTouches[0];
      if (!touch || event.touches.length > 0) return;
      const rowHeight = viewportElement!.clientHeight / term.rows;
      if (rowHeight <= 0) return;
      const cell = cellAt(touch.clientX, touch.clientY, rowHeight);
      send(`\x1b[<0;${cell.col};${cell.row}M\x1b[<0;${cell.col};${cell.row}m`);
    };
    const onDragCancel = (): void => {
      dragScroll = null;
      lastTouchEndedAt = performance.now();
    };
    viewportElement?.addEventListener("touchstart", onDragStart);
    viewportElement?.addEventListener("touchmove", onDragMove, { passive: false });
    viewportElement?.addEventListener("touchend", onDragEnd);
    viewportElement?.addEventListener("touchcancel", onDragCancel);

    /**
     * The wheel, for a session whose application asked for the mouse.
     *
     * xterm turns wheel notches into Up/Down arrow input whenever the active
     * buffer has no scrollback — its default assumption being that alt-screen
     * programs (vim) scroll with arrows. The agents this client hosts are
     * TUIs whose composers give Up/Down a different meaning: recall of
     * previously sent prompts. Scrolling the session then silently walks the
     * composer through history — input the user never typed (found
     * 2026-10-06, after the agent CLIs moved their TUIs to the alternate
     * screen, which is also when snapshot repaints made the buffer scrollless).
     *
     * A mouse-aware application gets its wheel as synthetic SGR notches —
     * the same reports a local terminal would send — so its transcript
     * scrolls. Handled here, by synthesis, rather than by replaying the app's
     * mouse DECSETs into the terminal: entering mouse reporting is what
     * switches xterm's selection service off entirely, and selection is the
     * only path a copy has to the viewing machine's clipboard (found
     * 2026-10-07 — replayed modes took drag-select, and with it copy, away).
     *
     * For everything else the wheel keeps its old behavior: nothing on the
     * alternate screen (there is no client-side history to scroll there),
     * native scrolling of a normal buffer, and `enable-mouse-events` keeps
     * marking the binary-passthrough hosts where the app really did enable
     * mouse reporting itself and xterm's own wheel path is live.
     */
    term.attachCustomWheelEventHandler((event: WheelEvent) => {
      if (!snapshots.mouseModes.includes(1006)) {
        if (term.buffer.active.type === "alternate" && !term.element?.classList.contains("enable-mouse-events")) {
          return false;
        }
        return true;
      }
      // The browser must not also try to scroll: the application owns the
      // scrolling now, and the fallbacks would fabricate arrow keys into the
      // composer or fight the app's repaint.
      event.preventDefault();
      const rect = viewportElement!.getBoundingClientRect();
      const rowHeight = viewportElement!.clientHeight / term.rows;
      const notches = wheelNotches(event.deltaY, rowHeight);
      if (notches !== 0) {
        const col = Math.min(term.cols, Math.max(1, 1 + Math.floor((event.clientX - rect.left) / (rect.width / term.cols))));
        const row = Math.min(term.rows, Math.max(1, 1 + Math.floor((event.clientY - rect.top) / rowHeight)));
        send(sgrWheelReports(notches, col, row));
      }
      return false;
    });

    /**
     * A click, for a session whose application asked for the mouse.
     *
     * Mouse-aware TUIs read clicks — cursor placement, buttons, transcript
     * focus — the same way they read the wheel. The click is forwarded only
     * on release, and only when the press was not a selection: a drag or a
     * double click is the user selecting text to copy, which must stay a
     * browser selection (see the wheel handler above for why that matters).
     *
     * How far the mouse moved decides that, not whether xterm holds a
     * selection. xterm starts one as soon as a press crosses the middle of a
     * cell, which a hand does within a pixel or two of an ordinary click. That
     * click used to be lost, and the one-cell selection it left held back every
     * repaint until it was cleared (found 2026-12-25).
     *
     * This is the desktop path. On a coarse pointer the touch path above
     * synthesizes the tap's click itself, and these listeners stay quiet for a
     * beat after any touch so a browser's compatibility mouse events cannot
     * double-send what the touch already sent.
     *
     * Listened for on the terminal root, not the viewport: on a desktop the
     * clicks land on `.xterm-screen`, which is a *sibling* of the viewport —
     * the pointer-events rule that routes touch to the viewport is
     * `@media (pointer: coarse)` only. The root receives both, plus nothing
     * else: the custom scrollbar renders outside the terminal element.
     *
     * Left button only, SGR encoding only — same boundary as the bridges
     * above. A click that lands outside the grid is clamped onto it, exactly
     * as the touch bridge clamps its reports.
     */
    let clickPress: { x: number; y: number } | null = null;
    const onMouseDown = (event: MouseEvent): void => {
      // A touch device synthesizes mouse events right after its touches — and
      // the touch path above has already sent the tap's click itself. Taking
      // these too would turn one tap into a double click.
      if (performance.now() - lastTouchEndedAt < 750) return;
      if (event.button !== 0 || !snapshots.mouseModes.includes(1006)) return;
      clickPress = { x: event.clientX, y: event.clientY };
    };
    const onMouseUp = (event: MouseEvent): void => {
      const press = clickPress;
      clickPress = null;
      if (event.button !== 0 || !press || !snapshots.mouseModes.includes(1006)) return;
      const rowHeight = viewportElement!.clientHeight / term.rows;
      // Movement beyond half a row was a drag; the selection owns it. So does a
      // double or triple click, and a shift-click that extends a selection.
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > rowHeight / 2) return;
      if (term.hasSelection() && (event.detail > 1 || event.shiftKey)) return;
      term.clearSelection();
      const cell = cellAt(event.clientX, event.clientY, rowHeight);
      send(`\x1b[<0;${cell.col};${cell.row}M\x1b[<0;${cell.col};${cell.row}m`);
    };
    term.element!.addEventListener("mousedown", onMouseDown);
    term.element!.addEventListener("mouseup", onMouseUp);

    // The last size this client successfully measured. Kept because a fit can fail
    // (a container with no layout yet) at exactly the moment the size is needed.
    let lastSize: { cols: number; rows: number } | null = null;

    const safeFit = (): { cols: number; rows: number } | null => {
      if (!host.clientWidth || !host.clientHeight) return null;
      try {
        // Deliberately not `fit.fit()`. That is exactly the two lines below with a
        // `_renderService.clear()` in front, and the clear is the flash: it blanks
        // the screen before every resize that changes the geometry, so collapsing
        // the sidebar wipes the terminal on the way to being wider. The resize
        // repaints from the buffer either way, so the clear buys nothing here.
        const dims = fit.proposeDimensions();
        if (dims && Number.isFinite(dims.cols) && Number.isFinite(dims.rows)) {
          if (dims.cols !== term.cols || dims.rows !== term.rows) {
            // Changing the width rewraps every wrapped line in the buffer, which
            // changes how many rows the history occupies. xterm keeps the scroll
            // *offset*, so a view that was pinned to the newest output is left
            // however many rows the rewrap added above it — the bounce, and the
            // apparent extra line break, is the newest line being pushed out of
            // view and then arriving back when output next lands.
            //
            // Re-pin in the same turn as the resize, so the two are one paint
            // rather than a jump and a correction.
            const wasAtBottom = atBottomRef.current;
            term.resize(dims.cols, dims.rows);
            if (wasAtBottom) term.scrollToBottom();
          }
        }
        lastSize = { cols: term.cols, rows: term.rows };
        return lastSize;
      } catch {
        return null;
      }
    };
    safeFit();

    /**
     * Tell the daemon how big this client's terminal is.
     *
     * The pty has one size, and it is whatever the last attached client said. So a
     * session started on a phone keeps that phone's width until something tells it
     * otherwise — which is why this has to fire reliably on *attach*, not only when
     * a window is dragged.
     *
     * Falls back to the last good measurement: on a fresh mount the container often
     * has no layout yet, `fit()` measures nothing, and sending nothing at all would
     * leave the pty at the previous device's width for the life of the session.
     */
    const sendSize = (): void => {
      const socket = socketRef.current;
      if (socket?.readyState !== WebSocket.OPEN) return;
      const size = safeFit() ?? lastSize;
      if (size) socket.send(JSON.stringify({ type: "resize", ...size }));
    };

    let resizeTimer: number | null = null;
    let resizeFrame: number | null = null;
    // The box the terminal was last fitted to.
    //
    // FitAddon blanks the screen — `_renderService.clear()` — before any resize that
    // changes the computed rows or columns, so every avoidable fit is a visible
    // flash. Two in a row, with the rows briefly spread apart between them, is one
    // fit that measured the box mid-layout followed by the one that got it right.
    // Recording what was actually fitted avoids both: measure only on a frame the
    // browser has already laid out, and only when the box really moved.
    let fittedTo = { width: host.clientWidth, height: host.clientHeight };

    const observer = new ResizeObserver(() => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
        resizeFrame = requestAnimationFrame(() => {
          if (disposed) return;
          if (host.clientWidth === fittedTo.width && host.clientHeight === fittedTo.height) return;
          fittedTo = { width: host.clientWidth, height: host.clientHeight };
          sendSize();
        });
      }, RESIZE_DEBOUNCE_MS);
    });
    observer.observe(host);

    const inputSub = term.onData((data) => {
      const socket = socketRef.current;
      if (socket?.readyState === WebSocket.OPEN) {
        lastInputAtRef.current = performance.now();
        socket.send(JSON.stringify({ type: "input", data }));
      }
    });

    /**
     * First frame back after a keystroke closes the loop: one console line per
     * spike, never one per frame (the timestamp is consumed on the first).
     */
    const noteInputLag = (): void => {
      const sentAt = lastInputAtRef.current;
      if (sentAt === 0) return;
      lastInputAtRef.current = 0;
      const ms = performance.now() - sentAt;
      if (ms >= INPUT_LAG_WARN_MS && ms <= INPUT_LAG_MAX_MS) {
        console.log(`[switchboard] ${Math.round(ms)}ms from keystroke to screen — compare the host daemon's [lag] lines at the same moment`);
      }
    };

    /**
     * The last clipboard sequence this terminal mount has seen, or null before
     * the first frame. The first frame only adopts the sequence — a copy made
     * before this page connected must not overwrite the clipboard of the
     * machine viewing it. It survives reconnects, which resend the session's
     * latest clipboard as part of their first frame.
     */
    let clipboardSeq: number | null = null;
    const applySessionClipboard = (clip: { seq: number; text: string } | undefined): void => {
      if (!clip || typeof clip.seq !== "number" || typeof clip.text !== "string") return;
      if (clipboardSeq !== null && clip.seq > clipboardSeq) {
        // The session copied something new (tmux copy-mode, an app's yank —
        // OSC 52 forwarded by the host). A copy the user just made server-side
        // is exactly what they want on the machine they are reading from.
        void navigator.clipboard?.writeText(clip.text).catch(() => {
          /* no focus or permission; the copy still lives in the session */
        });
      }
      clipboardSeq = clip.seq;
    };

    const connect = (): void => {
      if (closedRef.current) return;
      let snapshotHistory = "";
      const socket = new WebSocket(streamUrl(entry, sessionId, clientId, clientLabel));
      socket.binaryType = "arraybuffer";
      socketRef.current = socket;

      socket.onopen = () => {
        if (disposed || socket !== socketRef.current || closedRef.current) return;
        backoffRef.current = BACKOFF_START_MS;
        setState("connected");
        // The scrollback replay that follows is the full history; clear first so a
        // reconnect repaints rather than appends.
        term.reset();
        snapshots.reset();
        // Adopt this client's size immediately: the pty may still be sized for
        // whichever device attached last, and a TUI redrawing at the wrong width
        // writes over the lines below it rather than simply looking narrow.
        sendSize();
        // ...and again once the browser has laid the container out. On a fresh
        // mount the measurement above can happen before the element has any size,
        // and the ResizeObserver's own first callback may already have run and been
        // discarded while this socket was still connecting.
        requestAnimationFrame(() => {
          if (!closedRef.current) sendSize();
        });
      };

      socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
        if (disposed || socket !== socketRef.current) return;
        if (typeof event.data === "string") {
          try {
            const msg = JSON.parse(event.data) as Partial<Omit<TerminalSnapshot, "type">> & { type?: string; exitCode?: number; reason?: string };
            if (msg.type === "snapshot") {
              if (typeof msg.history === "string") snapshotHistory = msg.history;
              applySessionClipboard(msg.clipboard);
              snapshots.receive({ ...msg, history: snapshotHistory } as TerminalSnapshot);
              noteInputLag();
              const waiters = outputWaitersRef.current.splice(0);
              for (const waiter of waiters) waiter();
            } else if (msg.type === "exit") {
              setExitCode(msg.exitCode ?? null);
              setState("exited");
              closedRef.current = true;
            } else if (msg.type === "evicted") {
              const reason = msg.reason ?? "another client";
              setEvictedBy(reason);
              setState("evicted");
              closedRef.current = true;
              onEvictedRef.current?.(reason);
            }
          } catch {
            /* not a control frame we understand */
          }
          return;
        }
        term.write(new Uint8Array(event.data));
        noteInputLag();
        // Output means the agent has read what it was last sent — which is what a
        // pending Enter is waiting for.
        const waiters = outputWaitersRef.current;
        if (waiters.length > 0) {
          outputWaitersRef.current = [];
          for (const waiter of waiters) waiter();
        }
      };

      socket.onclose = (event) => {
        if (disposed || socket !== socketRef.current || closedRef.current) return;
        // 4404: the daemon no longer has this session.
        if (event.code === 4404) {
          setState("gone");
          closedRef.current = true;
          return;
        }
        setState("reconnecting");
        // Ask why, since the socket itself cannot say. Being locked out is not
        // something backing off will ever fix.
        void probeStreamAccess(entry, sessionId, clientId).then(({ locked, claimedBy }) => {
          if (closedRef.current) return;
          if (locked) {
            setLockedBy(claimedBy);
            setState("locked");
            closedRef.current = true;
            if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
            return;
          }
        });
        const delay = backoffRef.current;
        backoffRef.current = Math.min(delay * 2, BACKOFF_MAX_MS);
        retryTimerRef.current = window.setTimeout(connect, delay);
      };

      socket.onerror = () => {
        // onclose always follows; the backoff is handled there.
      };
    };

    connect();

    return () => {
      disposed = true;
      closedRef.current = true;
      outputWaitersRef.current = [];
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      observer.disconnect();
      host.removeEventListener("paste", onPaste, true);
      window.clearTimeout(plainPaste);
      if (noticeTimer !== null) window.clearTimeout(noticeTimer);
      setPasteNotice(null);
      viewportElement?.removeEventListener("touchstart", stopTouch);
      viewportElement?.removeEventListener("touchmove", stopTouch);
      viewportElement?.removeEventListener("touchstart", onDragStart);
      viewportElement?.removeEventListener("touchmove", onDragMove);
      viewportElement?.removeEventListener("touchend", onDragEnd);
      viewportElement?.removeEventListener("touchcancel", onDragCancel);
      term.element?.removeEventListener("mousedown", onMouseDown);
      term.element?.removeEventListener("mouseup", onMouseUp);
      setViewport(null);
      scrollSub.dispose();
      renderSub.dispose();
      inputSub.dispose();
      snapshots.dispose();
      snapshotsRef.current = null;
      socketRef.current?.close();
      socketRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [entry, sessionId, container, clientId, clientLabel, reconnectNonce]);

  return { state, exitCode, evictedBy, lockedBy, send, sendLine, reconnect, focus, pasteNotice, atBottom, scrollToBottom, viewport };
}
