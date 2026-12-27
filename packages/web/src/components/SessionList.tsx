import { sessionTitle } from "../state/sessionTitle.ts";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

import { api } from "../api/client.ts";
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
  useDisarmOutside(arming !== null, (target) => !!target.closest(`[data-arm-id="${arming}"]`), () => setArming(null));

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
            {host?<HostHeader state={host} now={now} onNewSession={() => onNewSession(host.entry.id)} onChanged={onChanged} />:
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
                  onClick={() => { setRenameError(""); void api.stopKeepingActive(host.entry, k.conversationId).catch((err: unknown) => setRenameError(err instanceof Error ? err.message : "Could not stop keeping it active")).finally(onChanged); }}>remove</button>
                {k.state === "failed" && (
                  <button type="button" className="shrink-0 rounded px-1.5 py-0.5 hover:bg-neutral-800" title="Try reopening it again"
                    onClick={() => { setRenameError(""); void api.keepActive(host.entry, k.conversationId, { harness: k.harness, agent: k.agent, cwd: k.cwd, ...(k.label && { label: k.label }) }).catch((err: unknown) => setRenameError(err instanceof Error ? err.message : "Could not retry")).finally(onChanged); }}>retry</button>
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
              const armed = arming === session.id;
              const act = () => {
                setArming(null);
                void api.killSession(state.entry, session.id).finally(onChanged);
              };
              const asking = reachable && session.status === "running" ? session.attention : undefined;
              const request = reachable && session.status === "running" && session.attentionRequest?.dismissedAt === undefined ? session.attentionRequest : undefined;
              // Red wins: a native prompt blocks the harness until it is answered.
              const flash = asking ? { color: "bg-red-500", label: ASKING[asking.kind] }
                : request ? { color: "bg-orange-500", label: `Needs your attention: ${request.reason}` } : null;
              const dropHere = drag !== null && drag.key !== key && drag.before === key;
              const dropAfter = drag !== null && drag.group.includes(key) && drag.before === null && key === group.at(-1) && drag.key !== key;
              return (
                <div
                  key={key}
                  ref={(el) => { if (el) rowEls.current.set(key, el); else rowEls.current.delete(key); }}
                  className={`relative flex w-full flex-wrap items-center gap-x-3 gap-y-1 border-l-2 px-4 py-2.5 text-left transition-colors ${
                    selectedId === session.id
                      ? "border-l-neutral-300 bg-neutral-800/60"
                      : "border-l-transparent hover:bg-neutral-900"
                  } ${reachable ? "" : "opacity-50"} ${drag?.key === key ? "opacity-40" : ""}`}
                >
                  {flash && (
                    <span className={`attention-flash pointer-events-none absolute inset-y-0 -left-0.5 w-[3px] ${flash.color}`}
                      title={flash.label} aria-label={flash.label} role="status" />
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
                        data-arm-id={session.id}
                        title={session.status === "exited" ? "Remove from the list" : "Kill this session"}
                        className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${
                          armed ? "bg-red-900/60 text-red-200 hover:bg-red-900" : "text-neutral-400 hover:bg-neutral-800 hover:text-red-400"
                        }`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!armed) {
                            setArming(session.id);
                            return;
                          }
                          act();
                        }}
                        // Clicking or tabbing anywhere else, or Escape, disarms it.
                        onBlur={() => setArming((prev) => (prev === session.id ? null : prev))}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") { setArming(null); return; }
                          if (e.key !== "Enter" && e.key !== " ") return;
                          e.stopPropagation();
                          if (!armed) {
                            setArming(session.id);
                            return;
                          }
                          act();
                        }}
                      >
                        {armed
                          ? session.status === "exited"
                            ? "Really delete?"
                            : "Really kill?"
                          : session.status === "exited"
                            ? "Delete"
                            : "✕"}
                      </span>
                    </>
                  )}
                  {request && (
                    <div className="flex w-full items-start gap-2 pl-6">
                      <span className="line-clamp-3 min-w-0 flex-1 break-words text-xs text-orange-400" title={request.reason}>{request.reason}</span>
                      <button type="button" title="Stop the flash. The agent is told you dismissed this, not that you approved it."
                        aria-label={`Dismiss the request from ${sessionTitle(session)}`}
                        className="shrink-0 rounded px-1.5 text-xs text-neutral-300 hover:bg-neutral-800"
                        onClick={async () => {
                          setRenameError("");
                          try {
                            await api.dismissAttention(state.entry, session.id, request.id);
                          } catch (err) {
                            setRenameError(err instanceof Error ? err.message : "Could not dismiss the request");
                          }
                          onChanged();
                        }}>Dismiss</button>
                    </div>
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
  onChanged,
}: {
  state: HostState;
  now: number;
  onNewSession: () => void;
  onChanged: () => void;
}) {
  const kept = state.keep?.length ?? 0;
  // Two clicks, like ✕: the first arms, the second ends every pinned session on the host.
  const [phase, setPhase] = useState<"idle" | "armed" | "busy">("idle");
  const restartButton = useRef<HTMLButtonElement>(null);
  useDisarmOutside(phase === "armed", (target) => restartButton.current?.contains(target) === true, () => setPhase((p) => (p === "armed" ? "idle" : p)));
  const [outcome, setOutcome] = useState<string | null>(null);
  const restart = async () => {
    setPhase("busy");
    setOutcome(null);
    try {
      const results = await api.restartKept(state.entry);
      const failed = results.filter((r) => r.result === "failed");
      setOutcome(failed.length
        ? `${failed.length} not restarted: ${failed.map((r) => `${r.label ?? r.conversationId.slice(0, 8)} (${r.detail ?? "failed"})`).join("; ")}`
        : null);
    } catch (err) {
      setOutcome(err instanceof Error ? err.message : String(err));
    } finally {
      setPhase("idle");
      onChanged();
    }
  };
  return (
    <div className="sticky top-0 z-10 flex items-center gap-2 border-y border-neutral-800/70 bg-neutral-950/95 px-4 py-1.5 backdrop-blur">
      <span className="truncate text-xs font-medium uppercase tracking-wide text-neutral-400">
        {state.entry.label}
      </span>
      <HostBadge state={state} now={now} />
      <span className="flex-1" />
      {outcome && <span role="alert" className="truncate text-[11px] text-red-400" title={outcome}>{outcome}</span>}
      {state.status === "ok" && kept > 0 && (
        <button
          ref={restartButton}
          onClick={() => (phase === "armed" ? void restart() : phase === "idle" && setPhase("armed"))}
          onBlur={() => setPhase((p) => (p === "armed" ? "idle" : p))}
          onKeyDown={(e) => { if (e.key === "Escape") setPhase((p) => (p === "armed" ? "idle" : p)); }}
          disabled={phase === "busy"}
          title={`Restart the ${kept} pinned session${kept === 1 ? "" : "s"} on this host: each is ended and resumed in a new terminal`}
          className={`rounded px-1.5 text-xs ${phase === "armed" ? "bg-amber-900/60 text-amber-100 hover:bg-amber-900" : "text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"} disabled:opacity-50`}
        >
          {phase === "busy" ? "restarting…" : phase === "armed" ? `Restart ${kept} pinned?` : "↻ 📌"}
        </button>
      )}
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

/**
 * Disarms a two-click control when the pointer goes down anywhere else. Blur alone is not enough:
 * Safari does not focus a button on click, so it never blurs.
 */
function useDisarmOutside(active: boolean, inside: (target: Element) => boolean, disarm: () => void): void {
  const latest = useRef({ inside, disarm });
  latest.current = { inside, disarm };
  useEffect(() => {
    if (!active) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !latest.current.inside(e.target)) latest.current.disarm();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [active]);
}
