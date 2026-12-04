import type { Db } from "./db.js";
import { openDaemonIncident, raiseDaemonIncident, resolveDaemonIncident } from "./operational-incidents.js";

export const OPERATIONAL_LOG_OPEN_TASK = "operational-log-store-open";

/**
 * Hold one daemon incident in the ledger while the operational log store
 * cannot be opened, so a daemon running without persisted logs is visible; a
 * later successful open resolves it.
 */
export function observeOperationalLogStoreOpen(ledger: Db, error: unknown): void {
  if (error !== null) {
    raiseDaemonIncident(ledger, { task: OPERATIONAL_LOG_OPEN_TASK, exitClass: "unavailable" });
    return;
  }
  const incidentId = openDaemonIncident(ledger, OPERATIONAL_LOG_OPEN_TASK);
  if (incidentId) resolveDaemonIncident(ledger, { incidentId, task: OPERATIONAL_LOG_OPEN_TASK });
}
