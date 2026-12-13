import type { Db } from "./db.js";
import { openDaemonIncident, raiseDaemonIncident, resolveDaemonIncident } from "./operational-incidents.js";
import type { Logger } from "./types.js";

export const GENERATED_STORAGE_TASK = "generated-storage-cleanup";
export const ACCEPTED_PAYLOAD_ALARM = 16;
/**
 * A handoff that has finished, or that no longer owns the update, and still
 * holds a release this long after its fence (or, unfenced, its admission
 * deadline) is stuck, not settling.
 */
export const FINISHED_HANDOFF_GRACE_MS = 24 * 60 * 60 * 1000;

export type HandoffRoot = { kind: 'root'; name: string; releases: string[]; active: boolean; fenced: boolean; since: number | null };
export type StorageRow = { storage: string; key: string; action: string; reason?: string; instance?: string };
export type GeneratedStorageState = { defects: unknown[]; roots: HandoffRoot[]; payloads: number };
export type GeneratedStorageOutcome = ({ outcome: "failed"; error: unknown } | { outcome: "completed"; result: GeneratedStorageState }) & { rows: StorageRow[] };
export type GeneratedStorageFindings = { failed: unknown; defects: unknown[]; pending: StorageRow[]; stale: HandoffRoot[]; payloads: number | null; shortfall: string | null };

function findings(pass: GeneratedStorageOutcome | null, shortfall: string | null, observedAt: number): GeneratedStorageFindings | null {
  const pending = pass ? pass.rows.filter(({ action }) => action === "interrupted" || action === "cleanup-pending") : [];
  if (pass?.outcome === "failed") return { failed: pass.error instanceof Error ? pass.error.message : pass.error, defects: [], pending, stale: [], payloads: null, shortfall };
  const { defects, roots, payloads } = pass?.result ?? { defects: [], roots: [], payloads: 0 };
  const stale = roots.filter(root => (root.fenced || !root.active) && (root.since === null || observedAt - root.since > FINISHED_HANDOFF_GRACE_MS));
  if (!defects.length && !pending.length && !stale.length && payloads <= ACCEPTED_PAYLOAD_ALARM && shortfall === null) return null;
  return { failed: null, defects, pending, stale, payloads, shortfall };
}

/**
 * One daemon incident while generated-storage cleanup cannot do its job: the
 * pass failed, a handoff entry is a defect, an entry was interrupted or its
 * disposal failed, a finished or ownerless handoff still holds a release a day
 * later, or accepted payloads accumulate past the alarm whatever the cause. A
 * busy entry is not a finding, but is logged, so that a pass that left entries
 * untouched is visible. Acceptance that is deferred for free space is a
 * finding until it is admitted. The incident reflects the last pass: the next
 * one without a finding resolves it. An incident left open by a previous
 * process is adopted.
 */
export class GeneratedStorageIncident {
  private incidentId: string | null;
  private lastPass: GeneratedStorageOutcome | null = null;
  private shortfall: string | null = null;

  constructor(private readonly db: Db, private readonly logger: Logger) {
    this.incidentId = openDaemonIncident(db, GENERATED_STORAGE_TASK);
  }

  observe(pass: GeneratedStorageOutcome, observedAt = Date.now()): GeneratedStorageFindings | null {
    const busy = pass.rows.filter(({ action }) => action === "busy");
    if (busy.length) this.logger("info", "generated_storage_busy", { subsystem: "request", rows: busy });
    this.lastPass = pass;
    return this.raise(observedAt);
  }

  /** Acceptance deferred because the run does not fit, with why; null once a run is admitted or none waits. */
  acceptanceShortfall(shortfall: string | null, observedAt = Date.now()): void {
    if (shortfall === this.shortfall) return;
    const raised = this.shortfall !== null;
    this.shortfall = shortfall;
    if (raised !== (shortfall !== null)) this.raise(observedAt);
  }

  private raise(observedAt: number): GeneratedStorageFindings | null {
    const found = findings(this.lastPass, this.shortfall, observedAt);
    try {
      if (found) {
        this.incidentId = raiseDaemonIncident(this.db, {
          task: GENERATED_STORAGE_TASK,
          exitClass: found.failed !== null ? "runner" : found.defects.length ? "validation" : found.pending.length || found.stale.length ? "runner" : "limit",
          observedAt,
          measurements: { defects: found.defects.length, cleanup_pending: found.pending.length, stale_roots: found.stale.length, payloads: found.payloads ?? -1, payload_alarm: ACCEPTED_PAYLOAD_ALARM,
            acceptance_deferred: found.shortfall === null ? 0 : 1 },
        }).incident_id;
      } else if (this.incidentId !== null) {
        resolveDaemonIncident(this.db, { incidentId: this.incidentId, task: GENERATED_STORAGE_TASK, observedAt });
        this.incidentId = null;
      }
    } catch (error) {
      this.logger("error", "generated_storage_incident_failed", { error: String(error) });
    }
    return found;
  }
}
