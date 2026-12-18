import { useEffect, useRef, useState } from "react";
import { api, type GateSettings, type GateRow, type GateDetail, type TaskRoute } from "../api/client.ts";
import type { HostEntry, HostState } from "../types.ts";

const button = "rounded border border-neutral-700 px-3 py-2 text-sm hover:bg-neutral-800 disabled:opacity-50";

export function TaskSettings({ states }: { states: HostState[] }) {
  const [selected, select] = useState("");
  const host = states.find(s => s.entry.id === selected)?.entry ?? states[0]?.entry;
  if (!host) return null;
  return <section>
    <h3 className="mb-2 text-xs uppercase tracking-wide text-neutral-500">Tasks</h3>
    {states.length > 1 && <label className="block text-xs">Host
      <select className="ml-2 rounded bg-neutral-800 p-2" value={host.id} onChange={e => select(e.target.value)}>
        {states.map(s => <option key={s.entry.id} value={s.entry.id}>{s.entry.label}</option>)}
      </select></label>}
    <TaskWorkers key={"w" + host.id + host.baseUrl + host.token} host={host}/>
    <HostGate key={host.id + host.baseUrl + host.token} host={host}/>
  </section>;
}

/** Pins a source's new tasks to one worker; this changes dispatch, not the history view. */
function TaskWorkers({ host }: { host: HostEntry }) {
  const [routes, setRoutes] = useState<TaskRoute[]>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [reload, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    api.taskRoutes(host).then(r => { if (active) setRoutes(r); }).catch(() => { if (active) setRoutes([]); });
    return () => { active = false; };
  }, [host.id, host.token, host.baseUrl, reload]);
  async function choose(source: string, worker: string) {
    setBusy(source); setError("");
    try { await api.chooseTaskHost(host, source, worker || null); }
    catch (e) { setError(String(e)); }
    finally { setBusy(""); refresh(n => n + 1); }
  }
  const pinnable = routes?.filter(r => r.hosts.length) ?? [];
  if (!pinnable.length) return null;
  return <div className="space-y-2 py-2">
    <p className="text-sm text-neutral-300">Worker for each source's new tasks</p>
    {pinnable.map(r => <label key={r.source} className="flex items-center gap-3 text-sm">
      <span className="min-w-0 flex-1 truncate">{r.source}</span>
      <select className="rounded bg-neutral-800 p-2" value={r.selectedHost ?? ""} disabled={busy === r.source}
        onChange={e => void choose(r.source, e.target.value)}>
        <option value="">Use profile routing</option>
        {[...new Set([...r.hosts, ...(r.selectedHost ? [r.selectedHost] : [])])].map(h => <option key={h}>{h}</option>)}
      </select>
    </label>)}
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </div>;
}

function HostGate({ host }: { host: HostEntry }) {
  const [settings, setSettings] = useState<GateSettings>();
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const [reload, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    api.gate(host).then(s => { if (active) setSettings(s); }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [host.id, host.token, host.baseUrl, reload]);
  return <div className="space-y-2 py-2">
    {settings?.configured && <button className={button} onClick={() => setOpen(true)}>Inspect incoming requests</button>}
    {settings && !settings.configured && <p className="text-sm text-neutral-400">Task intake is disabled on {host.label}.</p>}
    {error && <p role="alert" className="text-sm text-red-300">{error} <button className={button} onClick={() => { setError(""); refresh(n => n + 1); }}>Retry</button></p>}
    {open && <Inspector host={host} close={() => setOpen(false)}/>}
  </div>;
}

function Inspector({ host, close }: { host: HostEntry; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const [rows, setRows] = useState<GateRow[]>();
  const [detail, setDetail] = useState<GateDetail>();
  const [id, select] = useState<number>();
  const [version, refresh] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setError("");
    const load = id === undefined ? api.gateHistory(host).then(data => { if (active) setRows(data); })
      : api.gateDetail(host, id).then(data => { if (active) setDetail(data); });
    load.catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [id, version, host.id, host.baseUrl, host.token]);
  return <dialog ref={dialog} onCancel={close} aria-label="Incoming task requests" className="fixed inset-0 z-50 m-0 flex h-full max-h-none w-full max-w-none flex-col bg-neutral-950 p-4 text-neutral-100 sm:inset-y-6 sm:left-auto sm:right-6 sm:h-auto sm:max-w-2xl sm:rounded-lg sm:border sm:border-neutral-700">
    <header className="flex flex-wrap items-center gap-2 border-b border-neutral-800 pb-3">
      <h3 className="flex-1 font-semibold">Incoming requests · {host.label}</h3>
      <button className={button} onClick={() => refresh(v => v + 1)}>Refresh</button>
      <button autoFocus className={button} onClick={close}>Close</button>
    </header>
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto py-3 text-sm">
      {error && <p role="alert">{error}</p>}
      {id === undefined ? <>
        {rows?.length === 0 && <p>No incoming task requests yet.</p>}
        {rows?.map(row => <button key={row.id} className="block w-full rounded border border-neutral-800 p-3 text-left hover:bg-neutral-900" onClick={() => { setDetail(undefined); select(row.id); }}>
          <span className="block text-xs text-neutral-400">{new Date(row.at).toLocaleString()} · {row.source ?? "Unidentified caller"} · HTTP {row.http_status}</span>
          <span className="block pt-1">{row.reason}</span>
        </button>)}
      </> : <>
        <button className={button} onClick={() => select(undefined)}>← All requests</button>
        {detail && <>
          <p>{detail.source ?? "Unidentified caller"} · {new Date(detail.at).toLocaleString()}</p>
          <p className="font-semibold">{detail.reason}</p>
          <JsonBlock label="Incoming request" value={detail.request}/>
          <JsonBlock label={`Switchboard response · HTTP ${detail.http_status}`} value={detail.reply}/>
          {detail.jev_request != null && <JsonBlock label="JEV evaluation request" value={detail.jev_request}/>}
          {detail.jev_response != null && <JsonBlock label="JEV response" value={detail.jev_response}/>}
        </>}
      </>}
    </div>
  </dialog>;
}

function JsonBlock({ label, value }: { label: string; value: unknown }) {
  return <section><h4 className="mb-1 text-neutral-400">{label}</h4>
    <pre className="whitespace-pre-wrap break-words rounded bg-neutral-900 p-3 text-xs">{value == null ? "Unavailable" : JSON.stringify(value, null, 2)}</pre>
  </section>;
}
