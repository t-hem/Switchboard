import { useEffect, useState } from "react";
import { api, type Origin } from "../api/client.ts";
import type { HostEntry, HostState, SessionRef } from "../types.ts";

export function useSessionOrigins(
  hosts: HostEntry[],
  states: Map<string, HostState>,
  sessions: SessionRef[],
) {
  const [known, setKnown] = useState<Origin[]>([]);
  const controllers = JSON.stringify(
    hosts
      .filter((h) => states.get(h.id)?.health?.taskHistory && states.get(h.id)?.status === "ok")
      .map((h) => h.id),
  );
  const keys = JSON.stringify(
    [
      ...new Set(
        sessions.flatMap(({ session }) =>
          !session.managed && session.idempotencyKey?.startsWith("task-") ? [session.idempotencyKey] : [],
        ),
      ),
    ].sort(),
  );
  useEffect(() => {
    let current = true;
    const attempts = JSON.parse(keys) as string[],
      ids = JSON.parse(controllers) as string[];
    setKnown([]);
    async function load() {
      const queries = [];
      for (const host of hosts.filter((h) => ids.includes(h.id)))
        for (let i = 0; i < attempts.length; i += 256)
          queries.push(api.origins(host, attempts.slice(i, i + 256)));
      const results = await Promise.allSettled(queries);
      if (current) setKnown(results.flatMap((r) => (r.status === "fulfilled" ? r.value : [])));
    }
    void load();
    return () => {
      current = false;
    };
  }, [hosts, keys, controllers]);
  const byKey = new Map(known.map((o) => [o.attempt, o]));
  return sessions.map((row) => {
    const origin = byKey.get(row.session.idempotencyKey ?? "");
    return !row.session.managed && origin && origin.sessionId === row.session.id
      ? { ...row, session: { ...row.session, managed: origin } }
      : row;
  });
}
