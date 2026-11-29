import type { SessionSummary } from "./contracts.js";

/** A session's display name: its spawn task's first line, else its title, else its agent, else its short id; never its provider. */
export function sessionDisplayName(session: Pick<SessionSummary, "id" | "task" | "title" | "agent">): string {
  const task = session.task?.trim().split(/\r?\n/, 1)[0]?.trim();
  return task || session.title || session.agent || session.id.split(":").at(-1)!.slice(0, 8);
}
