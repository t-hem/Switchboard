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
  const [routes, setRoutes] = useState<TaskRoute[]>([]),
    [rows, setRows] = useState<TaskRow[]>([]),
    [next, setNext] = useState<number | null>(null);
  const [detail, setDetail] = useState<TaskDetail | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [refresh, setRefresh] = useState(0),
    [loading, setLoading] = useState(true);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    setDetail(null);
    setRows([]);
    setNext(null);
    Promise.all([
      api.taskRoutes(entry),
      api.taskPage(entry, source, pages.at(-1) ?? 0),
      id ? api.taskDetail(entry, id) : null,
    ])
      .then(([routes, page, detail]) => {
        if (current) {
          setRoutes(routes);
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
  const route = routes.find((r) => r.source === source);
  async function changeHost(host: string) {
    setBusy(true);
    setError("");
    try {
      await api.chooseTaskHost(entry, source, host || null);
      setRefresh((v) => v + 1);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-3 text-sm">
      <div className="flex justify-between">
        <h2 className="font-semibold">Task history</h2>
        <button className={button} onClick={() => setRefresh((v) => v + 1)}>
          Refresh
        </button>
      </div>
      <label className="block text-xs">
        Application
        <select
          className={field}
          value={source}
          onChange={(e) => {
            setSource(e.target.value);
            setId("");
            setPages([0]);
          }}
        >
          <option value="">All applications</option>
          {[
            ...new Set([
              ...routes.map((r) => r.source),
              ...rows.map((r) => r.source),
              ...(source ? [source] : []),
            ]),
          ]
            .sort()
            .map((s) => (
              <option key={s}>{s}</option>
            ))}
        </select>
      </label>
      {!!route?.hosts.length && (
        <label className="block text-xs">
          Worker for new tasks
          <select
            className={field}
            value={route.selectedHost ?? ""}
            disabled={busy}
            onChange={(e) => void changeHost(e.target.value)}
          >
            <option value="">Use profile routing</option>
            {[...new Set([...route.hosts, ...(route.selectedHost ? [route.selectedHost] : [])])].map((h) => (
              <option key={h}>{h}</option>
            ))}
          </select>
        </label>
      )}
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
              <span className="block truncate">{t.title}</span>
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
