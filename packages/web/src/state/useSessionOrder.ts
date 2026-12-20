import { useCallback, useEffect, useMemo, useState } from "react";

import type { HostState, SessionRef } from "../types.ts";
import { saveSessionOrder, sessionOrder } from "./hosts.ts";

/** One key per row. JSON keeps host and session IDs apart whatever characters they hold. */
export function rowKey(row: SessionRef): string {
  return JSON.stringify([row.hostId, row.session.id]);
}

function hostOf(key: string): string | null {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : null;
  } catch {
    return null;
  }
}

/**
 * The session list in the operator's own order. Nothing reorders it but a drag: a new
 * session joins at the bottom, and a closed one leaves without moving the rest.
 *
 * A key is only forgotten once its host has answered without that session. A host that
 * is offline or still loading keeps its places, so a restart or a dropped connection
 * does not send its sessions to the bottom when they come back.
 */
export function useSessionOrder(rows: SessionRef[], states: HostState[]) {
  const [order, setOrder] = useState<string[]>(sessionOrder);

  const reconciled = useMemo(() => {
    const present = new Set(rows.map(rowKey));
    const answered = new Set(states.filter((s) => s.status === "ok").map((s) => s.entry.id));
    const kept = order.filter((key) => present.has(key) || !answered.has(hostOf(key) ?? ""));
    const known = new Set(kept);
    const added = rows
      .filter((row) => !known.has(rowKey(row)))
      .sort((a, b) => a.session.createdAt - b.session.createdAt)
      .map(rowKey);
    return [...kept, ...added];
  }, [order, rows, states]);

  useEffect(() => {
    if (reconciled.length === order.length && reconciled.every((key, i) => key === order[i])) return;
    setOrder(reconciled);
    saveSessionOrder(reconciled);
  }, [reconciled, order]);

  const ordered = useMemo(() => {
    const index = new Map(reconciled.map((key, i) => [key, i]));
    return [...rows].sort((a, b) => (index.get(rowKey(a)) ?? Infinity) - (index.get(rowKey(b)) ?? Infinity));
  }, [rows, reconciled]);

  /**
   * Put `moved` immediately before `before` (or after the last of `group` when null).
   * Only the places `group` already holds change hands, so a drag inside one host's
   * section leaves every other section's order exactly as it was.
   */
  const move = useCallback((group: string[], moved: string, before: string | null) => {
    if (moved === before) return;
    const next = group.filter((key) => key !== moved);
    const at = before === null ? next.length : next.indexOf(before);
    next.splice(at < 0 ? next.length : at, 0, moved);
    const members = new Set(group);
    let i = 0;
    const result = reconciled.map((key) => (members.has(key) ? next[i++]! : key));
    setOrder(result);
    saveSessionOrder(result);
  }, [reconciled]);

  return { ordered, move };
}
