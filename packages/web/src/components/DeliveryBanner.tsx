import { useState } from "react";

import { api } from "../api/client.ts";
import type { DeliveryCheckRun, HostState } from "../types.ts";

/**
 * Says when a host has turned follow-up delivery off for an agent because its installed
 * version has not passed the delivery check, and lets the operator run that check. The
 * check uses a local model fixture and a private tmux server; it never touches the
 * operator's sessions or harness configuration.
 */
export function DeliveryBanner({ states, onDone }: { states: HostState[]; onDone: () => void }) {
  const [runs, setRuns] = useState<Record<string, DeliveryCheckRun | { error: string }>>({});
  const off = states.flatMap((state) =>
    (state.health?.agents ?? [])
      // A Bridge adapter that offers deliver supersedes the legacy version gate on that host.
      .filter((a) => a.available && a.delivery && a.delivery.status !== "verified" && !a.bridge?.capabilities.includes("deliver"))
      .map((agent) => ({ state, agent, delivery: agent.delivery! })),
  );
  if (off.length === 0) return null;

  const key = (host: string, agent: string) => `${host}\u0000${agent}`;
  const run = async (state: HostState, agent: string): Promise<void> => {
    const k = key(state.entry.id, agent);
    try {
      const started = await api.startDeliveryCheck(state.entry, agent);
      setRuns((r) => ({ ...r, [k]: started }));
      // A check takes seconds to a minute; poll its run until it finishes.
      for (let i = 0; i < 60; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const latest = (await api.deliveryChecks(state.entry)).find((c) => c.id === started.id);
        if (latest) setRuns((r) => ({ ...r, [k]: latest }));
        if (latest && latest.state !== "running") break;
      }
    } catch (err: unknown) {
      setRuns((r) => ({ ...r, [k]: { error: err instanceof Error ? err.message : "check failed to start" } }));
    }
    onDone();
  };

  const isRunning = (host: string, agent: string) => {
    const r = runs[key(host, agent)];
    return !!r && "state" in r && r.state === "running";
  };
  const idle = off.filter(({ state, agent }) => !isRunning(state.entry.id, agent.name));

  return (
    <div className="border-b border-neutral-800 bg-neutral-900/60 px-4 py-2 text-sm">
      {off.length > 1 && (
        <button
          className="mb-1 text-neutral-400 underline hover:text-neutral-200 disabled:opacity-50"
          disabled={idle.length === 0}
          onClick={() => { for (const { state, agent } of idle) void run(state, agent.name); }}
        >
          {idle.length === 0 ? "checking all…" : `check all (${idle.length})`}
        </button>
      )}
      {off.map(({ state, agent, delivery }) => {
        const r = runs[key(state.entry.id, agent.name)];
        const running = isRunning(state.entry.id, agent.name);
        return (
          <div key={key(state.entry.id, agent.name)} className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-amber-400">Follow-up delivery off</span>
            <span className="text-neutral-300">
              {states.length > 1 ? `${state.entry.label} · ` : ""}
              {agent.name} {delivery.version ?? "(unknown version)"} is {delivery.status}
            </span>
            <span className="text-neutral-500">(verified: {delivery.verifiedVersions.join(", ")})</span>
            {r && "error" in r && <span className="text-red-400">{r.error}</span>}
            {r && "state" in r && r.state !== "running" && (
              <span className={r.state === "passed" ? "text-emerald-400" : "text-red-400"} title={r.detail}>
                check {r.state}{r.state === "failed" && r.detail ? `: ${r.detail}` : ""}
              </span>
            )}
            <button
              className="text-neutral-400 underline hover:text-neutral-200 disabled:opacity-50"
              disabled={running}
              onClick={() => void run(state, agent.name)}
            >
              {running ? "checking…" : "run check"}
            </button>
          </div>
        );
      })}
    </div>
  );
}
