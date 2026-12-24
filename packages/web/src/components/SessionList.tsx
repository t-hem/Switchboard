import { sessionTitle } from "../state/sessionTitle.ts";
import { useCallback, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

import { api } from "../api/client.ts";
import { lockedSessions, saveLockedSessions } from "../state/hosts.ts";
import { relativeTime } from "../state/relativeTime.ts";
import { rowKey, useSessionOrder } from "../state/useSessionOrder.ts";
import type { HostState, Session, SessionRef } from "../types.ts";

/**
 * The folder a session runs in. A home or drive root says nothing on its own ("tom"),
 * so those show the whole path instead.
 */
export function folderLabel(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "") || cwd;
  if (/^(\/|\/root|\/home\/[^/]+|\/Users\/[^/]+|[A-Za-z]:|[A-Za-z]:\\Users\\[^\\]+)$/i.test(trimmed)) return cwd;
  return trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd;
}

const ASKING: Record<NonNullable<Session["attention"]>["kind"], string> = {
  approval: "Waiting for your approval",
  question: "Asking you a question",
};

export function SessionList({
  byApplication,
  states,
  merged,
  now,
  selectedId,
  onSelect,
  onNewSession,
  onChanged,
}: {
  byApplication:boolean;
  states: HostState[];
  merged: SessionRef[];
  now: number;
  selectedId: string | null;
  onSelect: (hostId: string, sessionId: string) => void;
  onNewSession: (hostId: string) => void;
  onChanged: () => void;
}) {
  // Two-step confirm, matching Settings' host removal: the first click arms, the
  // second acts. Both destinations here are irreversible enough to deserve it —
  // killing a live agent throws away however long it has been working, and once a
  // session is removed from the map nothing in the daemon remembers it.
  const [arming, setArming] = useState<string | null>(null);
  // A confirm step only helps someone who reads it. A lock is the deliberate act
  // that a reflexive click cannot perform, so it survives a reload and has to be
  // undone on purpose before the row can be closed at all.
  const [locked, setLocked] = useState<Set<string>>(lockedSessions);

  const toggleLock = useCallback((id: string) => {
    setLocked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      saveLockedSessions(next);
      return next;
    });
    setArming((prev) => (prev === id ? null : prev));
  }, []);

  const [renameError, setRenameError] = useState("");
  const { ordered, move } = useSessionOrder(merged, states);
  const groups:{title:string|null;host?:HostState;rows:SessionRef[]}[]=byApplication
    ? [...new Set(ordered.map(r=>r.session.managed?.source??null))].map(title=>({title,rows:ordered.filter(r=>(r.session.managed?.source??null)===title)}))
    : states.map(host=>({title:host.entry.label,host,rows:ordered.filter(r=>r.hostId===host.entry.id)}));

  // Dragging by the grip: pointer events rather than HTML drag and drop, which touch
  // screens do not deliver. A row is dropped before the row whose middle is below the
  // pointer, or after the last row of its own section.
  const rowEls = useRef(new Map<string, HTMLDivElement>());
  const [drag, setDrag] = useState<{ key: string; group: string[]; before: string | null } | null>(null);
  const targetFor = (group: string[], y: number): string | null => {
    for (const key of group) {
      const rect = rowEls.current.get(key)?.getBoundingClientRect();
      if (rect && y < rect.top + rect.height / 2) return key;
    }
    return null;
  };
  const gripHandlers = (key: string, group: string[]) => ({
    onPointerDown: (e: ReactPointerEvent<HTMLSpanElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDrag({ key, group, before: key });
    },
    onPointerMove: (e: ReactPointerEvent<HTMLSpanElement>) => {
      if (drag?.key !== key) return;
      const before = targetFor(group, e.clientY);
      if (before !== drag.before) setDrag({ ...drag, before });
    },
    onPointerUp: () => {
      if (drag?.key === key) move(group, key, drag.before);
      setDrag(null);
    },
    onPointerCancel: () => setDrag(null),
    onKeyDown: (e: ReactKeyboardEvent<HTMLSpanElement>) => {
      const i = group.indexOf(key);
      if (e.key === "ArrowUp" && i > 0) { e.preventDefault(); move(group, key, group[i - 1]!); }
      if (e.key === "ArrowDown" && i < group.length - 1) { e.preventDefault(); move(group, key, group[i + 2] ?? null); }
    },
  });
  return (
    <div className="flex flex-col">
      {renameError && <p role="alert" className="px-4 py-2 text-sm text-red-300">{renameError}</p>}
      {byApplication && !groups.length && <p className="px-4 py-3 text-sm text-neutral-500">No sessions.</p>}
      {groups.map(({title,host,rows}) => {
        return (
          <section key={host?.entry.id??title??""}>
            {host?<HostHeader state={host} now={now} onNewSession={() => onNewSession(host.entry.id)} />:
              <h2 className="border-y border-neutral-800 px-4 py-2 text-xs font-semibold">{title??"Unassigned sessions"}</h2>}
            {host?.status === "ok" && rows.length === 0 && (
              <p className="px-4 py-3 text-sm text-neutral-600">No sessions.</p>
            )}
            {host?.status === "ok" && host.keep?.filter((k) => k.state !== "running").map((k) => (
              <div key={k.conversationId} className="flex items-center gap-2 px-4 py-1.5 text-xs text-neutral-400">
                <span>📌</span>
                <span className="min-w-0 flex-1 truncate" title={`${k.cwd} · ${k.conversationId}`}>
                  {k.label ?? `${folderLabel(k.cwd)} · ${k.agent}`}{" "}
                  <span className={k.state === "failed" ? "text-red-400" : "text-amber-400"}>{k.state}</span>
                  {k.detail ? ` · ${k.detail}` : ""}
                </span>
                <button type="button" className="shrink-0 rounded px-1.5 py-0.5 hover:bg-neutral-800" title="Stop keeping this conversation active"
                  onClick={() => void api.stopKeepingActive(host.entry, k.conversationId).finally(onChanged)}>remove</button>
                {k.state === "failed" && (
                  <button type="button" className="shrink-0 rounded px-1.5 py-0.5 hover:bg-neutral-800" title="Try reopening it again"
                    onClick={() => void api.keepActive(host.entry, k.conversationId, { harness: k.harness, agent: k.agent, cwd: k.cwd, ...(k.label && { label: k.label }) }).finally(onChanged)}>retry</button>
                )}
              </div>
            ))}
            {rows.map((row) => {
              const { session, hostId } = row;
              const key = rowKey(row);
              const group = rows.map(rowKey);
              const state=host??states.find(s=>s.entry.id===hostId);
              if(!state)return null;
              const reachable=state.status==="ok";
              const isLocked = locked.has(session.id);
              const armed = arming === session.id;
              const act = () => {
                setArming(null);
                void api.killSession(state.entry, session.id).finally(onChanged);
              };
              const asking = reachable && session.status === "running" ? session.attention : undefined;
              const dropHere = drag !== null && drag.key !== key && drag.before === key;
              const dropAfter = drag !== null && drag.group.includes(key) && drag.before === null && key === group.at(-1) && drag.key !== key;
              return (
                <div
                  key={key}
                  ref={(el) => { if (el) rowEls.current.set(key, el); else rowEls.current.delete(key); }}
                  className={`relative flex w-full items-center gap-3 border-l-2 px-4 py-2.5 text-left transition-colors ${
                    selectedId === session.id
                      ? "border-l-neutral-300 bg-neutral-800/60"
                      : "border-l-transparent hover:bg-neutral-900"
                  } ${reachable ? "" : "opacity-50"} ${drag?.key === key ? "opacity-40" : ""}`}
                >
                  {asking && (
                    <span className="attention-flash pointer-events-none absolute inset-y-0 -left-0.5 w-[3px] bg-red-500"
                      title={ASKING[asking.kind]} aria-label={ASKING[asking.kind]} role="status" />
                  )}
                  {dropHere && <span className="pointer-events-none absolute inset-x-0 top-0 h-0.5 bg-sky-400" />}
                  {dropAfter && <span className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-sky-400" />}
                  <span
                    role="button"
                    tabIndex={0}
                    title="Drag to reorder (or focus and use the arrow keys)"
                    aria-label={`Reorder ${sessionTitle(session)}`}
                    className="-ml-1 shrink-0 cursor-grab touch-none select-none px-0.5 text-sm leading-none text-neutral-600 hover:text-neutral-300 active:cursor-grabbing"
                    {...gripHandlers(key, group)}
                  >⠿</span>
                  <button type="button" className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    onClick={() => onSelect(state.entry.id, session.id)}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-neutral-200">
                      {sessionTitle(session)}
                    </span>
                    <span className="block truncate text-xs text-neutral-500" title={session.cwd}>
                      {!reachable
                        ? "host unreachable · "
                        : session.status === "exited"
                          ? `exited${session.exitCode !== null ? ` (${session.exitCode})` : ""} · `
                          : ""}
                      {folderLabel(session.cwd)} · {session.agent}
                    </span>
                    {(byApplication || session.managed) && <span className="block truncate text-xs text-neutral-400">
                      {[byApplication?state.entry.label:session.managed?.source,session.managed?.kind==="permanent"?"Permanent agent":session.managed?"Temporary task":null].filter(Boolean).join(" · ")}
                    </span>}
                    {session.recovery && <span className="block text-xs text-amber-400">{session.recovery}</span>}
                  </span>
                  </button>
                  {reachable && (
                    <>
                      {state.keep && session.status === "running" && session.conversation && !session.managed && (() => {
                        const conv = session.conversation;
                        const kept = state.keep.find((k) => k.sessionId === session.id || (k.conversationId === conv.id && k.harness === conv.harness));
                        return (
                          <button type="button" aria-pressed={!!kept}
                            title={kept ? `Kept active (${kept.state}${kept.detail ? `: ${kept.detail}` : ""}). Click to stop keeping it active; the session keeps running.`
                              : "Keep active: reopen this conversation whenever it is not running"}
                            aria-label={`${kept ? "Stop keeping" : "Keep"} ${sessionTitle(session)} active`}
                            className={`shrink-0 rounded p-1.5 text-xs hover:bg-neutral-800 ${kept ? "" : "opacity-30 hover:opacity-80"}`}
                            onClick={async () => {
                              setRenameError("");
                              try {
                                if (kept) await api.stopKeepingActive(state.entry, kept.conversationId);
                                else await api.keepActive(state.entry, conv.id, { harness: conv.harness, agent: session.agent, cwd: session.cwd, label: sessionTitle(session) });
                                onChanged();
                              } catch (err) {
                                setRenameError(err instanceof Error ? err.message : "Could not change keep active");
                              }
                            }}>📌</button>
                        );
                      })()}
                      <button type="button" title="Edit session title" aria-label={`Edit title for ${sessionTitle(session)}`}
                        className="shrink-0 rounded p-1.5 text-neutral-400 hover:bg-neutral-800"
                        onClick={async () => {
                          const input = window.prompt("Session title (leave empty to restore the default)", sessionTitle(session));
                          if (input === null) return;
                          setRenameError("");
                          try {
                            await api.setSessionTitle(state.entry, session.id, input.trim() || null);
                            onChanged();
                          } catch (err) {
                            setRenameError(err instanceof Error ? err.message : "Could not save the title");
                          }
                        }}>✎</button>
                      <span
                        role="button"
                        tabIndex={0}
                        aria-pressed={isLocked}
                        title={isLocked ? "Unlock to allow closing" : "Lock against an accidental close"}
                        // No colour classes: these glyphs are colour emoji and paint from
                        // their own palette, so a text colour here renders nothing and only
                        // reads as intent that is not happening. Open versus closed shackle
                        // is what distinguishes the states.
                        className="shrink-0 rounded px-1.5 py-0.5 text-xs hover:bg-neutral-800"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleLock(session.id);
                        }}
                        onKeyDown={(e) => {
                          if (e.key !== "Enter" && e.key !== " ") return;
                          e.stopPropagation();
                          toggleLock(session.id);
                        }}
                      >
                        {isLocked ? "🔒" : "🔓"}
                      </span>
                      <span
                        role="button"
                        tabIndex={isLocked ? -1 : 0}
                        aria-disabled={isLocked}
                        title={
                          isLocked
                            ? "Locked — unlock first"
                            : session.status === "exited"
                              ? "Remove from the list"
                              : "Kill this session"
                        }
                        // Locked keeps the unlocked colour and is scaled down by opacity
                        // rather than given a darker token of its own. Two different
                        // colour tokens have to be compared to be trusted, and that
                        // comparison got this backwards once already; an opacity cannot
                        // resolve to something brighter than the value it applies to.
                        className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${
                          isLocked
                            ? "cursor-not-allowed text-neutral-400 opacity-40"
                            : armed
                              ? "bg-red-900/60 text-red-200 hover:bg-red-900"
                              : "text-neutral-400 hover:bg-neutral-800 hover:text-red-400"
                        }`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isLocked) return;
                          if (!armed) {
                            setArming(session.id);
                            return;
                          }
                          act();
                        }}
                        onKeyDown={(e) => {
                          if (e.key !== "Enter" && e.key !== " ") return;
                          e.stopPropagation();
                          if (isLocked) return;
                          if (!armed) {
                            setArming(session.id);
                            return;
                          }
                          act();
                        }}
                      >
                        {isLocked
                          ? "✕"
                          : armed
                            ? session.status === "exited"
                              ? "Really delete?"
                              : "Really kill?"
                            : session.status === "exited"
                              ? "Delete"
                              : "✕"}
                      </span>
                    </>
                  )}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

function HostHeader({
  state,
  now,
  onNewSession,
}: {
  state: HostState;
  now: number;
  onNewSession: () => void;
}) {
  return (
    <div className="sticky top-0 z-10 flex items-center gap-2 border-y border-neutral-800/70 bg-neutral-950/95 px-4 py-1.5 backdrop-blur">
      <span className="truncate text-xs font-medium uppercase tracking-wide text-neutral-400">
        {state.entry.label}
      </span>
      <HostBadge state={state} now={now} />
      <span className="flex-1" />
      {state.status === "ok" && (
        <button
          onClick={onNewSession}
          title="New session on this host"
          className="rounded px-1.5 text-sm text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
        >
          +
        </button>
      )}
    </div>
  );
}

function HostBadge({ state, now }: { state: HostState; now: number }) {
  if (state.status === "ok") {
    return <span className="text-[11px] text-neutral-600">{state.health?.platform}</span>;
  }
  if (state.status === "checking") {
    return <span className="text-[11px] text-neutral-600">checking…</span>;
  }
  if (state.status === "unauthorized") {
    return <span className="text-[11px] text-red-400">token rejected</span>;
  }
  return (
    <span className="text-[11px] text-neutral-500" title={state.error ?? undefined}>
      offline
      {state.lastSeenAt !== null && ` · last seen ${relativeTime(state.lastSeenAt, now)}`}
    </span>
  );
}
