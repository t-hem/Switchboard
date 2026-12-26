import { sessionTitle } from "../state/sessionTitle.ts";
import { useEffect, useRef } from "react";

import { useTerminal, type ConnectionState } from "../hooks/useTerminal.ts";
import { MobileInputBar } from "./MobileInputBar.tsx";
import { TerminalScrollbar } from "./TerminalScrollbar.tsx";
import type { HostEntry, Session } from "../types.ts";

const CONNECTION_LABEL: Record<ConnectionState, { text: string; className: string }> = {
  connecting: { text: "connecting", className: "text-neutral-400" },
  connected: { text: "connected", className: "text-emerald-400" },
  reconnecting: { text: "reconnecting…", className: "text-amber-400" },
  exited: { text: "session exited", className: "text-neutral-500" },
  evicted: { text: "taken over", className: "text-amber-400" },
  locked: { text: "locked by another client", className: "text-amber-400" },
  gone: { text: "session gone", className: "text-neutral-500" },
};

export function TerminalView({
  entry,
  session,
  selectedAt,
  clientId,
  clientLabel,
  onBack,
  sidebarCollapsed,
  onExpandSidebar,
  onEvicted,
  onTakeOver,
}: {
  entry: HostEntry;
  session: Session;
  /** Changes each time the operator chooses this session, even if it is already open. */
  selectedAt: number;
  clientId: string;
  clientLabel: string;
  onBack: () => void;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onEvicted: (reason: string) => void;
  onTakeOver: () => void;
}) {
  const container = useRef<HTMLDivElement | null>(null);
  const term = useTerminal({ entry, sessionId: session.id, container, clientId, clientLabel, onEvicted });
  const status = CONNECTION_LABEL[term.state];

  // Choosing a session is choosing to type in it. Not on a touch device: focus raises the
  // on-screen keyboard over the terminal, and MobileInputBar is the way to type there.
  const { focus } = term;
  useEffect(() => {
    if (!window.matchMedia("(pointer: coarse)").matches) focus();
  }, [selectedAt, focus]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2 border-b border-neutral-800 px-3 py-2">
        <button
          onClick={onBack}
          className="rounded px-1.5 py-0.5 text-sm text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100 md:hidden"
        >
          ‹ Back
        </button>
        {/* Only while collapsed, and only at desktop width: below `md` the sidebar is
            reached with ‹ Back above, which is the same journey by another name. */}
        {sidebarCollapsed && (
          <button
            aria-label="Show sessions"
            title="Show sessions"
            onClick={onExpandSidebar}
            className="hidden rounded px-1.5 py-0.5 text-sm text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100 md:block"
          >
            ☰
          </button>
        )}
        <span className="min-w-0 flex-1 truncate text-sm text-neutral-200">{sessionTitle(session)}</span>
        <span className="hidden shrink-0 text-xs text-neutral-600 sm:inline">
          {entry.label} · {session.cols}×{session.rows}
        </span>
        <span className={`shrink-0 text-xs ${status.className}`}>{status.text}</span>
      </header>

      {term.state === "locked" && (
        <div className="flex items-center gap-3 border-b border-amber-900/50 bg-amber-950/40 px-3 py-2 text-sm text-amber-200">
          <span className="flex-1">
            {term.lockedBy ? `${term.lockedBy} holds this host.` : "Another client holds this host."} Reconnecting
            cannot help until you take it back.
          </span>
          <button
            className="shrink-0 rounded border border-amber-700/60 px-2 py-0.5 hover:bg-amber-900/40"
            onClick={onTakeOver}
          >
            Take over
          </button>
        </div>
      )}

      {term.state === "exited" && (
        <div className="border-b border-neutral-800 bg-neutral-900/60 px-3 py-2 text-sm text-neutral-400">
          Session exited{term.exitCode !== null ? ` with code ${term.exitCode}` : ""}. Scrollback below is
          the last thing it printed.
        </div>
      )}

      <div className="relative min-h-0 flex-1 overflow-hidden bg-[#0b0d10] p-1">
        <div ref={container} className="h-full w-full" />
        <TerminalScrollbar viewport={term.viewport} />
        {/* Scrolled up with output still arriving, there is otherwise no way back to
            the live view on a phone — no End key, and the buffer keeps growing. */}
        {term.pasteNotice && (
          <div role="status" className="absolute bottom-3 left-3 rounded border border-neutral-600 bg-neutral-900/90 px-3 py-2 text-xs text-neutral-100 shadow-lg">
            {term.pasteNotice}
          </div>
        )}
        {!term.atBottom && (
          <button
            onClick={term.scrollToBottom}
            aria-label="Jump to latest output"
            className="absolute bottom-3 right-6 rounded-full border border-neutral-600 bg-neutral-900/90 px-3 py-2 text-xs text-neutral-100 shadow-lg backdrop-blur active:bg-neutral-700"
          >
            ↓ Latest
          </button>
        )}
      </div>

      {/* Phone only: on a desktop the real keyboard is already the better input. */}
      <div className="md:hidden">
        <MobileInputBar send={term.send} sendLine={term.sendLine} disabled={term.state !== "connected"} />
      </div>
    </div>
  );
}
