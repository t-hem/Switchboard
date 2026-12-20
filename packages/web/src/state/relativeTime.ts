import { POLL_INTERVAL_MS } from "./polling.ts";

/** A host is never known more freshly than its last poll, so shorter reads as "just now". */
const JUST_NOW_MS = POLL_INTERVAL_MS * 2;

export function relativeTime(from: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - from) / 1000));
  if (seconds * 1000 < JUST_NOW_MS) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
