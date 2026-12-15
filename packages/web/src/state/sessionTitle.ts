import type { Session } from "../types.ts";

export function sessionTitle(session: Session): string {
  if (session.titles) {
    const {user, external, harness} = session.titles;
    return user ?? external ?? harness ?? session.label;
  }
  if (session.customTitle) return session.customTitle;
  // Older workers stored both explicit and generated labels in the same field.
  const directory = session.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  const generated = session.managed
    ? `${session.managed.source} · ${session.managed.taskId}`
    : `${directory} · ${session.agent}`;
  const explicit = session.hasLaunchLabel ?? (session.label !== generated);
  return explicit ? session.label : session.title || session.label;
}
