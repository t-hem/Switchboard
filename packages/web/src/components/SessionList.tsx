import { sessionTitle } from "../state/sessionTitle.ts";
import { useCallback, useState } from "react";

import { api } from "../api/client.ts";
import { lockedSessions, saveLockedSessions } from "../state/hosts.ts";
import type { HostState, SessionRef } from "../types.ts";
import { StatusDot, activityOf, relativeTime } from "./StatusDot.tsx";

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
  const groups:{title:string|null;host?:HostState;rows:SessionRef[]}[]=byApplication
    ? [...new Set(merged.map(r=>r.session.managed?.source??null))].map(title=>({title,rows:merged.filter(r=>(r.session.managed?.source??null)===title)}))
    : states.map(host=>({title:host.entry.label,host,rows:merged.filter(r=>r.hostId===host.entry.id)}));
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
            {rows.map(({ session,hostId }) => {
              const state=host??states.find(s=>s.entry.id===hostId);
              if(!state)return null;
              const reachable=state.status==="ok";
              const isLocked = locked.has(session.id);
              const armed = arming === session.id;
              const act = () => {
                setArming(null);
                void api.killSession(state.entry, session.id).finally(onChanged);
              };
              return (
                <div
                  key={hostId+":"+session.id}
                  className={`flex w-full items-center gap-3 border-l-2 px-4 py-2.5 text-left transition-colors ${
                    selectedId === session.id
                      ? "border-l-neutral-300 bg-neutral-800/60"
                      : "border-l-transparent hover:bg-neutral-900"
                  } ${reachable ? "" : "opacity-50"}`}
                >
                  <button type="button" className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    onClick={() => onSelect(state.entry.id, session.id)}>
                  <StatusDot activity={reachable ? activityOf(session, now) : "unknown"} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-neutral-200">
                      {sessionTitle(session)}
                    </span>
                    <span className="block truncate text-xs text-neutral-500">
                      {!reachable
                        ? "host unreachable — state unknown"
                        : session.status === "exited"
                          ? `exited${session.exitCode !== null ? ` (${session.exitCode})` : ""}`
                          : relativeTime(session.lastOutputAt, now)}
                      {/* An exited session has no pid worth reporting — the process is
                          already gone. The space it occupied is the natural home for
                          the control that clears the row. */}
                      {reachable && session.status === "exited" ? null : (
                        <>
                          {" · pid "}
                          {session.pid}
                        </>
                      )}
                      {session.model !== undefined && (
                        <>
                          {" · "}
                          <span className="text-neutral-400">{session.model}</span>
                        </>
                      )}
                    </span>
                    <span className="block truncate text-xs text-neutral-500" title={session.cwd}>{session.cwd}</span>
                    <span className="block truncate text-xs text-neutral-500">{session.agent}</span>
                    {(byApplication || session.managed) && <span className="block truncate text-xs text-neutral-400">
                      {[byApplication?state.entry.label:session.managed?.source,session.managed?.kind==="permanent"?"Permanent agent":session.managed?"Temporary task":null].filter(Boolean).join(" · ")}
                    </span>}
                    {session.recovery && <span className="block text-xs text-amber-400">{session.recovery}</span>}
                  </span>
                  </button>
                  {reachable && (
                    <>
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
