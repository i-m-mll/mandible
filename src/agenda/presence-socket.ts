import type { RawData, WebSocket } from "ws";
import { AGENDA_PRESENCE_REPORT, type AgendaSession } from "../contracts.js";
import { attribute } from "../main-thread-work.js";
import type { AgendaPresence } from "./presence.js";

function parseReport(data: RawData) {
  try {
    return AGENDA_PRESENCE_REPORT.safeParse(JSON.parse(data.toString()));
  } catch {
    return null;
  }
}

/**
 * Takes one page's presence connection: each report replaces what the page
 * shows, its session refs resolved now, and closing the connection drops it.
 * A malformed report closes the connection.
 */
export function acceptAgendaPresencePage(ws: WebSocket, presence: AgendaPresence,
  resolve: (ref: string) => AgendaSession | null): void {
  const page = {};
  ws.on("message", attribute("ws:agenda_presence", (data: RawData) => {
    const report = parseReport(data);
    if (!report?.success) {
      ws.close(1007, "invalid presence report");
      return;
    }
    const sessions = report.data.sessions.flatMap((ref) => resolve(ref) ?? []);
    presence.report(page, sessions, report.data.visible);
  }));
  ws.on("close", () => presence.closed(page));
}
