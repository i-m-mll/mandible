import type { Db } from "./db.js";
import { openDaemonIncident, raiseDaemonIncident, resolveDaemonIncident } from "./operational-incidents.js";
import { unsettledDisposition, type UnsettledRecord } from "./generated-storage-unsettled.js";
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
export type GeneratedStorageState = { defects: unknown[]; roots: HandoffRoot[]; payloads: number };
export type GeneratedStorageOutcome = ({ outcome: "failed"; error: unknown } | { outcome: "completed"; result: GeneratedStorageState }) & { unsettled: UnsettledRecord[] };
export type GeneratedStorageFindings = { failed: unknown; defects: unknown[]; unsettled: UnsettledRecord[]; stale: HandoffRoot[]; payloads: number | null };

function findings(pass: GeneratedStorageOutcome, observedAt: number): GeneratedStorageFindings | null {
  const unsettled = pass.unsettled.filter(record => unsettledDisposition(record, observedAt) === "finding");
  if (pass.outcome === "failed") return { failed: pass.error instanceof Error ? pass.error.message : pass.error, defects: [], unsettled, stale: [], payloads: null };
  const { defects, roots, payloads } = pass.result;
  const stale = roots.filter(root => (root.fenced || !root.active) && (root.since === null || observedAt - root.since > FINISHED_HANDOFF_GRACE_MS));
  if (!defects.length && !unsettled.length && !stale.length && payloads <= ACCEPTED_PAYLOAD_ALARM) return null;
  return { failed: null, defects, unsettled, stale, payloads };
}

/**
 * One daemon incident while generated-storage cleanup cannot do its job: the
 * pass failed, a handoff entry is a defect, an entry or a hold has lasted too
 * long (`unsettledDisposition`), a finished or ownerless handoff still holds a
 * release a day later, or accepted payloads accumulate past the alarm whatever
 * the cause. It reflects the last pass: the next one without a finding resolves
 * it. An incident left open by a previous process is adopted.
 */
export class GeneratedStorageIncident {
  private incidentId: string | null;

  constructor(private readonly db: Db, private readonly logger: Logger) {
    this.incidentId = openDaemonIncident(db, GENERATED_STORAGE_TASK);
  }

  observe(pass: GeneratedStorageOutcome, observedAt = Date.now()): GeneratedStorageFindings | null {
    const found = findings(pass, observedAt);
    try {
      if (found) {
        this.incidentId = raiseDaemonIncident(this.db, {
          task: GENERATED_STORAGE_TASK,
          exitClass: found.failed !== null ? "runner" : found.defects.length ? "validation" : found.unsettled.length || found.stale.length ? "runner" : "limit",
          observedAt,
          measurements: { defects: found.defects.length, unsettled: found.unsettled.length, stale_roots: found.stale.length, payloads: found.payloads ?? -1, payload_alarm: ACCEPTED_PAYLOAD_ALARM },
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
