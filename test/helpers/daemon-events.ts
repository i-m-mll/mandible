/**
 * Daemon log events, as the daemon logger mirrors them to stderr. The spy is
 * removed by `vi.restoreAllMocks()`.
 */
import { vi } from "vitest";

export function recordDaemonEvents(): (event: string) => Array<Record<string, unknown>> {
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return event => lines.flatMap(chunk => chunk.split("\n")).flatMap(line => {
    try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; }
  }).filter(entry => entry.event === event);
}

/** The jobs and requests the backstop check reported recovering. */
export function backstopRecoveries(events: ReturnType<typeof recordDaemonEvents>): Array<{ job: unknown; request_id: unknown }> {
  return events("request_backstop_recovered").map(({ job, request_id }) => ({ job, request_id }));
}
