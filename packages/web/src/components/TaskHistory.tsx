import { useEffect, useState } from "react";
import { api, type TaskDetail, type TaskRoute, type TaskRow } from "../api/client.ts";
import type { HostEntry, HostState, SessionRef } from "../types.ts";
const field = "block w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-1.5 text-sm";
const button = "rounded border border-neutral-700 px-2 py-1 text-xs hover:bg-neutral-800";
type Props = { hosts: HostState[]; merged: SessionRef[]; onSelect: (host: string, session: string) => void };
export function TaskHistory({ hosts, ...props }: Props) {
  const options = hosts.filter((h) => h.status === "ok" && h.health?.taskHistory);
  const [id, setId] = useState("");
  const entry = (id ? options.find((h) => h.entry.id === id) : options[0])?.entry;
  if (!options.length) return <p className="p-4 text-sm text-neutral-400">No reachable task intake host.</p>;
  return (
    <div className="space-y-3 p-3">
      {(options.length > 1 || !entry) && (
        <label className="block text-xs">
          Intake host
          <select className={field} value={entry?.id ?? ""} onChange={(e) => setId(e.target.value)}>
            {!entry && <option value="">Select a reachable intake host</option>}
            {options.map((h) => (
              <option key={h.entry.id} value={h.entry.id}>
                {h.entry.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {entry && (
        <History
          key={entry.id}
          entry={entry}
          {...props}
          merged={props.merged.filter((r) => hosts.some((h) => h.entry.id === r.hostId && h.status === "ok"))}
        />
      )}
    </div>
  );
}
function History({ entry, merged, onSelect }: { entry: HostEntry } & Omit<Props, "hosts">) {
  const [source, setSource] = useState(""),
    [pages, setPages] = useState<number[]>([0]),
    [id, setId] = useState("");
  const [routes, setRoutes] = useState<TaskRoute[]>([]);
  const [rows, setRows] = useState<TaskRow[]>([]),
    [next, setNext] = useState<number | null>(null);
  const [sources,setSources] = useState<string[]>([]);
  const [detail, setDetail] = useState<TaskDetail | null>(null),
    [error, setError] = useState(""),
    [refresh, setRefresh] = useState(0),
    [loading, setLoading] = useState(true);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    setDetail(null);
    setRows([]);
    setNext(null);
    // Counts are informational; a failed read must not hide the history.
    api.taskRoutes(entry).then((r) => { if (current) setRoutes(r); }).catch(() => undefined);
    Promise.all([
      api.taskPage(entry, source, pages.at(-1) ?? 0),
      id ? api.taskDetail(entry, id) : null,
    ])
      .then(([page, detail]) => {
        if (current) {
          setSources(page.sources ?? [...new Set(page.tasks.map(t=>t.source))].sort());
          setRows(page.tasks);
          setNext(page.next);
          setDetail(detail);
        }
      })
      .catch((e) => {
        if (current) setError(String(e));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [entry, source, pages, id, refresh]);
  return (
    <div className="space-y-3 text-sm">
      <div className="flex justify-between">
        <h2 className="font-semibold">Task history</h2>
        <button className={button} onClick={() => setRefresh((v) => v + 1)}>
          Refresh
        </button>
      </div>
      <label className="block text-xs">
        Source
        <select
          className={field}
          value={source}
          onChange={(e) => {
            setSource(e.target.value);
            setId("");
            setPages([0]);
          }}
        >
          <option value="">All sources</option>
          {sources.map((s) => (
              <option key={s}>{s}</option>
            ))}
        </select>
      </label>
      {source && (() => {
        const route = routes.find((r) => r.source === source);
        return route?.active !== undefined && (
          <p className="text-xs text-neutral-400">
            Current tasks: {route.active}{route.limit !== undefined && ` of ${route.limit}`}
          </p>
        );
      })()}
      {loading && <p className="text-neutral-400">Loading task history…</p>}
      {error && (
        <p role="alert" className="text-amber-300">
          {error}
        </p>
      )}
      {id ? (
        <>
          <button className={button} onClick={() => setId("")}>
            Back to tasks
          </button>
          {detail && (
            <>
              <p className="break-all">
                {detail.source} · {detail.status}
                <br />
                <small>{detail.id}</small>
              </p>
              <h3 className="font-medium">Sessions</h3>
              {detail.attempts.length === 0 && <p>No launch attempt.</p>}
              {detail.attempts.map((a) => {
                const link = merged.find(
                  (r) =>
                    r.session.id === a.sessionId &&
                    (r.session.idempotencyKey === a.id || r.session.managed?.taskId === detail.id),
                );
                return (
                  <div key={a.id} className="break-words">
                    {a.host} · {a.kind} · {a.onCompletion} on completion
                    <br />
                    {link ? (
                      <button className={button} onClick={() => onSelect(link.hostId, link.session.id)}>
                        Open session
                      </button>
                    ) : (
                      <small>{a.sessionId ?? "Awaiting session ID"}</small>
                    )}
                  </div>
                );
              })}
              <h3 className="font-medium">Terminal</h3>
              {detail.execution && (
                <p className="text-xs">
                  <span className={EXECUTION_TONE[detail.execution.status]}>{detail.execution.status}</span>
                  {detail.execution.reason ? ` · ${detail.execution.reason.replace("_", " ")}` : ""}
                  {detail.execution.exitCode !== null ? ` · exit ${detail.execution.exitCode}` : ""}
                  {detail.execution.error ? ` · ${detail.execution.error.code}${detail.execution.error.message ? `: ${detail.execution.error.message}` : ""}` : ""}
                </p>
              )}
              <ol className="space-y-1">
                {lifecycle(detail).map((e, i) => (
                  <li key={i} className="break-words text-xs">
                    {e.at !== null && <><time>{new Date(e.at).toLocaleString()}</time> · </>}{e.text}
                  </li>
                ))}
              </ol>
              {detail.result !== null && (
                <>
                  <h3 className="font-medium">Result</h3>
                  <pre className="whitespace-pre-wrap break-words text-xs">
                    {JSON.stringify(detail.result, null, 2)}
                  </pre>
                </>
              )}
              <h3 className="font-medium">Events</h3>
              <ol className="space-y-1">
                {detail.events.map((e, i) => (
                  <li key={i} className="break-words text-xs">
                    <time>{new Date(e.at).toLocaleString()}</time> · {e.kind}
                  </li>
                ))}
              </ol>
            </>
          )}
        </>
      ) : (
        <>
          {!rows.length && !loading && !error && <p className="text-neutral-400">No tasks on this page.</p>}
          {rows.map((t) => (
            <button
              key={t.id}
              className="block w-full border-t border-neutral-800 py-2 text-left"
              onClick={() => setId(t.id)}
            >
              <span className="block truncate">{t.title || t.id}</span>
              <small>
                {t.source} · {t.status} · {new Date(t.createdAt).toLocaleDateString()}
              </small>
            </button>
          ))}
          <div className="flex gap-2">
            {pages.length > 1 && (
              <button className={button} onClick={() => setPages((p) => p.slice(0, -1))}>
                Newer tasks
              </button>
            )}
            {next && (
              <button className={button} onClick={() => setPages((p) => [...p, next])}>
                Older tasks
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

const EXECUTION_TONE: Record<NonNullable<TaskDetail["execution"]>["status"], string> = {
  pending: "text-neutral-400",
  open: "text-emerald-400",
  complete: "text-neutral-300",
  error: "text-red-400",
  unknown: "text-amber-400",
};

/** The terminal's lifecycle across attempts: launch, stall, stop and closure, oldest first. */
function lifecycle(detail: TaskDetail): { at: number | null; text: string }[] {
  const out: { at: number | null; text: string }[] = [];
  for (const a of detail.attempts) {
    out.push({ at: a.createdAt, text: `Attempt on ${a.host}${a.sessionId ? ` · session ${a.sessionId}` : " · no session yet"}` });
    if (a.stall) out.push({ at: a.stall.at, text: `Stalled: ${a.stall.stopReason}${a.stall.message ? ` · ${a.stall.message}` : ""}` });
    if (a.error) out.push({ at: a.endedAt, text: `Launch failed: ${a.error.code}${a.error.message ? ` · ${a.error.message}` : ""}` });
    else if (a.endedAt !== null) out.push({ at: a.endedAt, text: `Closed: ${(a.exitReason ?? "exited").replace("_", " ")}${a.exitCode !== null ? ` · exit ${a.exitCode}` : ""}` });
  }
  if (detail.stop) {
    if (detail.stop.sentAt) out.push({ at: detail.stop.sentAt, text: "Stop sent to the worker" });
    out.push({ at: null, text: detail.stop.acknowledged ? "Stop acknowledged by the worker" : "Stop requested, not acknowledged yet" });
  }
  // Untimed entries stay where they are; timed ones sort by time.
  const timed = out.filter((e) => e.at !== null).sort((x, y) => x.at! - y.at!);
  return [...timed, ...out.filter((e) => e.at === null)];
}
