import type { Db } from "./db.js";
import { openDaemonIncident, raiseDaemonIncident, resolveDaemonIncident } from "./operational-incidents.js";
import type { Logger } from "./types.js";

export const GENERATED_STORAGE_TASK = "generated-storage-cleanup";
export const ACCEPTED_PAYLOAD_ALARM = 16;
const HEALTHY_PASSES_TO_RESOLVE = 2;
/**
 * A handoff that has finished, or that no longer owns the update, and still
 * holds a release this long after its fence (or, unfenced, its admission
 * deadline) is stuck, not settling.
 */
export const FINISHED_HANDOFF_GRACE_MS = 24 * 60 * 60 * 1000;

type Row = { action: string };
export type HandoffRoot = { kind: 'root'; name: string; releases: string[]; active: boolean; fenced: boolean; since: number | null };
export type GeneratedStorageResult = { scratch: Row[]; releases: Row[]; defects: unknown[]; roots: HandoffRoot[]; payloads: number };
export type GeneratedStoragePass = { outcome: "failed"; error: unknown } | { outcome: "completed"; result: GeneratedStorageResult };
export type GeneratedStorageFindings = { failed: unknown; defects: unknown[]; pending: Row[]; stale: HandoffRoot[]; payloads: number | null };

function findings(pass: GeneratedStoragePass, observedAt: number): GeneratedStorageFindings | null {
  if (pass.outcome === "failed") return { failed: pass.error instanceof Error ? pass.error.message : pass.error, defects: [], pending: [], stale: [], payloads: null };
  const { scratch, releases, defects, roots, payloads } = pass.result;
  const pending = [...scratch, ...releases].filter(row => row.action === "cleanup-pending");
  const stale = roots.filter(root => (root.fenced || !root.active) && (root.since === null || observedAt - root.since > FINISHED_HANDOFF_GRACE_MS));
  if (!defects.length && !pending.length && !stale.length && payloads <= ACCEPTED_PAYLOAD_ALARM) return null;
  return { failed: null, defects, pending, stale, payloads };
}

/**
 * One daemon incident while generated-storage cleanup cannot do its job: the
 * pass failed, a handoff entry is a defect, a disposal is stuck, a finished or
 * ownerless handoff still holds a release a day later, or accepted
 * payloads accumulate past the alarm whatever the cause. Consecutive healthy
 * passes resolve it; an incident left open by a previous process is adopted.
 */
export class GeneratedStorageIncident {
  private incidentId: string | null;
  private healthyPasses = 0;

  constructor(private readonly db: Db, private readonly logger: Logger) {
    this.incidentId = openDaemonIncident(db, GENERATED_STORAGE_TASK);
  }

  observe(pass: GeneratedStoragePass, observedAt = Date.now()): GeneratedStorageFindings | null {
    const found = findings(pass, observedAt);
    try {
      if (found) {
        this.healthyPasses = 0;
        this.incidentId = raiseDaemonIncident(this.db, {
          task: GENERATED_STORAGE_TASK,
          exitClass: found.failed !== null ? "runner" : found.defects.length ? "validation" : found.pending.length || found.stale.length ? "runner" : "limit",
          observedAt,
          measurements: { defects: found.defects.length, cleanup_pending: found.pending.length, stale_roots: found.stale.length, payloads: found.payloads ?? -1, payload_alarm: ACCEPTED_PAYLOAD_ALARM },
        }).incident_id;
      } else if (this.incidentId !== null && ++this.healthyPasses >= HEALTHY_PASSES_TO_RESOLVE) {
        resolveDaemonIncident(this.db, { incidentId: this.incidentId, task: GENERATED_STORAGE_TASK, observedAt });
        this.incidentId = null;
        this.healthyPasses = 0;
      }
    } catch (error) {
      this.logger("error", "generated_storage_incident_failed", { error: String(error) });
    }
    return found;
  }
}
