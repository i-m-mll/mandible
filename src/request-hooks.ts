/**
 * Request hooks — configurable post-request-action hooks.
 *
 * Replaces the hardcoded build_dist_if_src_changed / restart_mandible_if_dist_changed
 * logic that was previously in request-land.sh. Hooks are stored in the request_hooks
 * table and executed after successful request actions (merge, commit, etc.).
 *
 * Bug: 4afab83
 *
 * Issue 27241e6 — hook execution is durable, bounded, and honest:
 *
 *   - Execution state lives in `request_hook_executions`, one row per
 *     (request, hook), written BEFORE the process is spawned. A daemon
 *     that dies between the merge and hook completion therefore leaves a
 *     durable record of unfinished convergence instead of losing it.
 *   - Each row snapshots the hook id and the exact command bytes plus their
 *     SHA-256 digest at the moment execution begins. A retry reruns those
 *     snapshotted bytes — it never reruns the merge, and it never silently
 *     substitutes a command the operator edited afterwards.
 *   - Execution is at-least-once with a bounded attempt budget. The row is the
 *     idempotency key: planning is INSERT OR IGNORE, so a resumed sweep adopts
 *     an existing row rather than starting a second run of the same hook.
 *   - The child process receives a scrubbed allowlist environment, never the
 *     daemon's full ambient `process.env`.
 */

import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { findRuntimeDeliveryIntents, verifyRuntimeHandoffAuthority, type RuntimePublicationBinding, type RuntimeDeliveryReference, type RuntimeDeliveryIntent } from "./runtime-handoff-proof.js";
import { readRuntimeHandoffLock, runtimeHandoffLockRefusal, readRuntimeHandoffRetirement, type RuntimeHandoffLock } from "../scripts/runtime-handoff-lock.mjs";
import { inspectServiceDefinitions, serviceInstallationContext, runtimeHandoffReadiness } from "../scripts/service-definitions.mjs";
import type { RequestPublicationBlocker } from "./contracts.js";
import { requestChangesBuildInputs, MANDIBLE_REBUILD_HOOK_ID } from "./runtime-build-scope.js";
import { observationPending, runtimeObservationAcceptance, runtimeHandoffDisposition, runtimeReceiptAcceptanceMarker } from "../scripts/runtime-observation.mjs";

import { extractSuccessfulMergeCommitSha } from "./request-signature-verification.js";
import { appendRequestLifecycleEvent } from "./request-lifecycle.js";
import { systemAction } from "./identity/resolver.js";
import { getDb } from "./db.js";
import { getMandibleHome } from "./platform-paths.js";
import { raiseUserNotification } from "./notices/user-notifications.js";
import type { Db } from "./db.js";
import type {
  RequestConvergence,
  RequestConvergenceHookSummary,
  RequestConvergenceState,
  RequestGoLiveSupersession,
  RequestRuntimeVerification,
  RequestHook,
  RequestHookAlert,
  RequestHookExecutionResult,
  RequestHookInput,
  RequestHookRun,
  RequestHookRunAttempt,
  RequestHookRunState,
  MandibleRequest,
  RequestType,
} from "./types.js";

export type { RequestHookExecutionResult };

export interface RuntimeHandoffJournal {
  schema: string;
  binding: RuntimePublicationBinding;
  bindingDigest: string;
  phase: string;
  error?: string;
  receipt?: unknown;
  acknowledgedAt?: number;
  bridgeInstalled?: boolean;
  cleanupStartedAt?: number;
  launch?: unknown;
  attempt?: { id: string; actor: unknown; enteredAt: number; deadline: number; state: 'running' | 'complete' | 'failed';
    effects: Record<string, unknown>; receipt?: unknown; receiptDigest?: string; fence?: unknown };
  cleanup?: { state: 'pending' | 'complete' | 'failed'; [key: string]: unknown };
  recovery?: { digest: string; failureDigest: string; receipt: unknown; actor: unknown; observedAt: number };
}

export interface RuntimeCleanupDebt {
  request_id: string;
  reason: string | null;
  blockers: unknown[];
  attempted_at: number | null;
}

export interface RuntimeVerificationResult {
  outcome: 'confirmed' | 'pending';
  reason?: string;
  retainedFailure?: boolean;
}

export interface RuntimeHandoffClient {
  readRuntimeHandoff(home: string, requestId: string, executionId: string): RuntimeHandoffJournal | null | Promise<RuntimeHandoffJournal | null>;
  readRuntimeHandoffPhase(home: string, requestId: string, executionId: string): string | undefined | Promise<string | undefined>;
  verifyRuntimeHandoffReceipt(journal: RuntimeHandoffJournal, options: { probe: boolean }): Promise<unknown>;
  completePaintedRuntimeHandoff?(journal: RuntimeHandoffJournal, options: {
    proof: string; actor: unknown; guard: () => void;
  }): Promise<RuntimeHandoffJournal>;
  runtimeHandoffDrainIdentity?(journal: RuntimeHandoffJournal): string | null;
  acknowledgeRuntimeHandoff(binding: RuntimePublicationBinding, options?: { verifiedReceipt?: unknown; acceptedReceiptDigest?: string }): Promise<unknown>;
  runtimeHandoffNeedsAcknowledgment?(journal: RuntimeHandoffJournal): boolean | Promise<boolean>;
  scheduleRuntimeHandoffCleanup?(journal: RuntimeHandoffJournal): Promise<{ cleanup: 'complete' } | { cleanup: 'pending'; reason: string; wake: string; expected?: boolean }>;
  runtimeHandoffCleanupWake?(journal: RuntimeHandoffJournal): string;
  closeQuiescentRuntimeHandoff?(home: string, options: { actor: unknown }): Promise<{
    outcome: 'released' | 'blocked' | 'none'; requestId?: string; executionId?: string; reason?: string }>;
  retireFailedRuntimeHandoff(home: string, input: { bindingDigest: string; actor: unknown; reason: string }): unknown;
}

/** The required hook whose runtime handoff self-updates this installation. */
export { MANDIBLE_REBUILD_HOOK_ID } from "./runtime-build-scope.js";

/**
 * Issue 27241e6 — attempt budget for one (request, hook) pair. Three attempts
 * covers the realistic transient failures (a busy lock, a host that was mid
 * restart) without turning a genuinely broken hook into an unbounded retry
 * loop that never surfaces to the operator.
 */
export const REQUEST_HOOK_MAX_ATTEMPTS = 3;

/** A hook as planned for one request, with the attempts it is allowed. */
export type PlannedRequestHook = RequestHook & { max_attempts: number };

/** `unsettled` limits reconciliation to rows still in flight and the row the handoff lock names. */
export type RuntimeHandoffReconcileScope = "all" | "unsettled";

/** Persisted hook output is bounded so one runaway hook cannot bloat the DB. */
const MAX_PERSISTED_OUTPUT_CHARS = 64 * 1024;

import { requestHookTimeoutMs } from "./request-hook-timeout.js";
export { requestHookTimeoutMs };

// --- Execution environment contract (issue 27241e6) ---------------------------

/**
 * The only ambient variables a hook inherits. Everything else the daemon holds
 * — tokens, provider credentials, session ids, editor and shell customization,
 * `MANDIBLE_*` daemon configuration — is deliberately dropped, because a hook
 * command is operator-registered but not operator-supervised at run time.
 *
 * A hook that needs anything beyond this list must resolve it itself from the
 * repository it runs in, or the operator must widen this list deliberately.
 */
export const REQUEST_HOOK_ENV_ALLOWLIST: readonly string[] = [
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
];

/**
 * PATH is controlled rather than inherited: an inherited PATH lets whatever
 * launched the daemon decide which `git`, `node`, or `npm` a protected-merge
 * finalizer executes.
 */
export const REQUEST_HOOK_BASE_PATH = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
].join(":");

/** Setting key an operator can use to replace the controlled hook PATH. */
export const REQUEST_HOOK_PATH_SETTING = "request_hooks.path";

export function requestHookPath(db: Db | null, homeDir: string): string {
  const override = readSettingValue(db, REQUEST_HOOK_PATH_SETTING);
  if (override && override.trim()) {
    return override.trim();
  }
  const userBins = homeDir
    ? [`${homeDir}/.local/bin`, `${homeDir}/.cargo/bin`, `${homeDir}/bin`]
    : [];
  return [...userBins, REQUEST_HOOK_BASE_PATH].join(":");
}

function readSettingValue(db: Db | null, key: string): string | null {
  if (!db) return null;
  try {
    const row = db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(key) as { value?: string } | undefined;
    return typeof row?.value === "string" ? row.value : null;
  } catch {
    return null;
  }
}

export interface RequestHookEnvContext {
  hook_id: string;
  hook_label: string;
  attempt: number;
  execution_id: string;
  command_digest: string;
  /** The attempt's recorded `started_at`, in epoch milliseconds. */
  started_at: number;
}

/**
 * Build the scrubbed environment for one hook attempt. Callers must never merge
 * `process.env` into the result — the whole point of this function is that the
 * hook contract is an explicit allowlist plus the documented MANDIBLE_* facts.
 */
export function buildRequestHookEnv(
  request: MandibleRequest,
  context: RequestHookEnvContext,
  options: { db?: Db | null; source?: NodeJS.ProcessEnv } = {},
): Record<string, string> {
  const source = options.source ?? process.env;
  const env: Record<string, string> = {};
  for (const key of REQUEST_HOOK_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) {
      env[key] = value;
    }
  }
  if (!env.HOME) {
    // A hook with no HOME cannot resolve `~/.local/bin` or a git config; fall
    // back to the process owner's home rather than handing it an empty string.
    try {
      env.HOME = os.homedir();
    } catch {
      /* no home resolvable — leave unset */
    }
  }
  env.PATH = requestHookPath(options.db ?? null, env.HOME ?? "");
  // A finalizer is non-interactive by construction; say so rather than letting
  // a hook inherit an interactive terminal's capabilities.
  env.TERM = "dumb";
  env.CI = "true";

  env.MANDIBLE_REQUEST_ID = request.id;
  env.MANDIBLE_REQUEST_TYPE = request.type;
  env.MANDIBLE_REQUEST_REPO = request.repo ?? "";
  env.MANDIBLE_REQUEST_BRANCH = request.head_branch ?? "";
  env.MANDIBLE_REQUEST_BASE_BRANCH = request.base_branch ?? "";
  // These reviewed revisions stay stable after the protected checkout moves
  // on. Post-merge hooks must use them instead of retry-time HEAD when deciding
  // which convergence work the original merge required.
  env.MANDIBLE_REQUEST_MERGE_BASE_SHA = request.merge_preflight_base_sha ?? "";
  env.MANDIBLE_REQUEST_MERGE_HEAD_SHA = request.merge_effective_head_sha ?? request.merge_head_sha ?? "";
  env.MANDIBLE_REQUEST_MERGE_COMMIT_SHA = extractSuccessfulMergeCommitSha(request.output) ?? "";
  env.MANDIBLE_HOOK_ID = context.hook_id;
  env.MANDIBLE_HOOK_LABEL = context.hook_label;
  env.MANDIBLE_HOOK_ATTEMPT = String(context.attempt);
  env.MANDIBLE_HOOK_EXECUTION_ID = context.execution_id;
  env.MANDIBLE_HOOK_COMMAND_DIGEST = context.command_digest;
  env.MANDIBLE_HOOK_STARTED_AT = String(context.started_at);
  return env;
}

export function requestHookCommandDigest(command: string): string {
  return createHash("sha256").update(command, "utf8").digest("hex");
}

// --- Convergence projection ---------------------------------------------------

/**
 * Issue 27241e6 — the honest answer to "is this merge live?".
 *
 *   none      — no hook was registered for this request; merged is all there is
 *   complete  — every planned hook run reached `complete`
 *   failed    — a required hook exhausted its attempts
 *   pending   — a run is still runnable (never attempted, or retryable)
 *
 * `failed` outranks `pending`: once a required hook is terminally failed the
 * request is not going to converge on its own, and saying "pending" would be
 * the same dishonesty this issue exists to remove.
 */
export function convergenceStateFromRuns(runs: readonly RequestHookRun[]): RequestConvergenceState {
  if (runs.length === 0) return "none";
  if (runs.some((run) => run.required && (run.state === "failed" || run.state === "retired"))) return "failed";
  if (runs.some((run) => run.state === "pending" || run.state === "running")) return "pending";
  return "complete";
}

export function isRuntimeHandoffPending(result: Pick<RequestHookExecutionResult, "hook_id" | "runtime_delivery">): boolean {
  return result.hook_id === MANDIBLE_REBUILD_HOOK_ID && !!result.runtime_delivery;
}

export function formatHookExecutionResult(result: RequestHookExecutionResult, retry = false): string {
  const status = isRuntimeHandoffPending(result)
    ? "handoff pending: the new daemon is starting; convergence will be reported"
    : result.exit_code === 0 ? "ok" : `failed (exit ${result.exit_code})`;
  return `[hook: ${result.label}] ${retry ? "retry " : ""}${status} (${result.duration_ms}ms)\n`;
}

export function summarizeConvergenceRun(run: RequestHookRun): RequestConvergenceHookSummary {
  return {
    hook_id: run.hook_id,
    label: run.hook_label,
    state: run.state,
    required: run.required,
    attempts: run.attempts,
    max_attempts: run.max_attempts,
    exit_code: run.exit_code,
    failure: run.state === "failed" || run.state === 'retired' ? run.output.trim().split("\n").at(-1)?.trim() || null : null,
    command_digest: run.command_digest,
    started_at: run.started_at,
    finished_at: run.finished_at,
  };
}

export class RequestHookManager {
  private readonly db: Db;
  private readonly handoffClient?: RuntimeHandoffClient;
  private readonly serviceDefinitionInspector: typeof inspectServiceDefinitions;
  /** Immutable publication intents; absence is never cached because publication precedes bootstrap. */
  private readonly deliveryIntents = new Map<string, RuntimeDeliveryIntent>();
  /**
   * Blocked cleanups by receipt digest, each with the wake key it last waited on
   * and the cleanup epoch it saw. A cleanup runs again only when its wake key
   * changes, another cleanup changes state (a new epoch), or a caller asks.
   */
  private readonly cleanupWaits = new Map<string, { wake: string; epoch: number; error?: Error }>();
  private readonly cleanupQueued = new Set<string>();
  private cleanupEpoch = 0;
  private cleanupQueue: Promise<void> = Promise.resolve();
  /**
   * Requests whose reconciliation keeps failing on a terminal run, which cannot
   * record the failure, valued by the failure classes reported. Such a run is
   * still retried on every sweep; only the report is deduplicated.
   */
  private readonly reportedHandoffFailures = new Map<string, Set<string>>();
  /** Superseded deliveries whose stuck state this daemon has already cleared. */
  private readonly supersededDeliveries = new Set<string>();
  private reconciliationInFlight = false;
  private readonly verificationInFlight = new Set<string>();

  constructor(db?: Db, options: { handoffClient?: RuntimeHandoffClient; serviceDefinitionInspector?: typeof inspectServiceDefinitions } = {}) {
    this.db = db ?? getDb();
    this.handoffClient = options.handoffClient;
    this.serviceDefinitionInspector = options.serviceDefinitionInspector ?? inspectServiceDefinitions;
  }

  private handoffPath(run: RequestHookRun): string {
    if (!/^[a-zA-Z0-9-]+$/.test(run.request_id) || !/^[a-zA-Z0-9-]+$/.test(run.id)) throw new Error("Invalid runtime handoff identity");
    return path.join(getMandibleHome(), "config", "local-sessions", "handoff", `${run.request_id}-${run.id}`, "journal.json");
  }

  private hasRuntimeHandoff(run: RequestHookRun): boolean {
    return run.hook_id === MANDIBLE_REBUILD_HOOK_ID && !!run.runtime_delivery;
  }

  private mapRuns(rows: readonly Record<string, unknown>[]): RequestHookRun[] {
    const unknown = rows.filter(row => row.hook_id === MANDIBLE_REBUILD_HOOK_ID && !this.deliveryIntents.has(String(row.id)));
    const intents = findRuntimeDeliveryIntents(this.db, unknown.map(row => ({
      requestId: String(row.request_id), executionId: String(row.id), hookId: String(row.hook_id), commandDigest: String(row.command_digest),
    })));
    for (const [id, intent] of intents) this.deliveryIntents.set(id, intent);
    return rows.map(row => {
      const intent = this.deliveryIntents.get(String(row.id));
      if (intent && (intent.publication.requestId !== row.request_id || intent.publication.hookId !== row.hook_id
          || intent.publication.commandDigest !== row.command_digest)) throw new Error("Runtime delivery reference no longer matches its hook.");
      const run = mapRunRow(row, null);
      if (intent) run.runtime_delivery = { publicationEvidence: { ...intent.publicationEvidence }, journal: this.handoffPath(run) };
      return run;
    });
  }

  /** Whether merging this repo self-updates the running installation. */
  selfUpdatesRuntime(repo: string | null | undefined): boolean {
    return this.selfUpdatingRepos(repo ? [repo] : []).has(repo ?? "");
  }

  selfUpdatingRepos(repos: string[]): Set<string> {
    if (repos.length === 0) return new Set();
    const rows = this.db.prepare(
      "SELECT repo_pattern FROM request_hooks WHERE id = ? AND enabled = 1 AND request_type = 'merge'",
    ).all(MANDIBLE_REBUILD_HOOK_ID) as Array<{ repo_pattern: string }>;
    const patterns = new Set(rows.map(row => row.repo_pattern));
    return new Set(repos.filter(repo => Boolean(repo) && (patterns.has("*") || patterns.has(repo))));
  }

  runtimeHandoffLock(): RuntimeHandoffLock | null {
    return readRuntimeHandoffLock(getMandibleHome());
  }

  /** Rebuild executions still in flight, and the one the handoff lock names: what an `unsettled` reconciliation reads. */
  private unsettledRebuildRuns(): RequestHookRun[] {
    return this.mapRuns(this.db.prepare("SELECT * FROM request_hook_executions WHERE hook_id = ? AND (state IN ('pending', 'running') OR id IS ?) ORDER BY created_at ASC")
      .all(MANDIBLE_REBUILD_HOOK_ID, this.runtimeHandoffLock()?.executionId ?? null) as Record<string, unknown>[]);
  }

  /** Whether a rebuild execution with a recorded runtime delivery is pending or running. */
  runtimeDeliveryUnsettled(): boolean {
    return this.hasDurableTables() && this.unsettledRebuildRuns().some(run => (run.state === 'pending' || run.state === 'running') && !!run.runtime_delivery);
  }

  /** Delivered self-updates whose cleanup is still waiting, with what each one waits for. */
  async pendingRuntimeCleanups(): Promise<RuntimeCleanupDebt[]> {
    if (!this.hasDurableTables()) return [];
    const runtime: RuntimeHandoffClient = this.handoffClient ?? await import(new URL('../scripts/runtime-handoff.mjs', import.meta.url).href);
    const rows = this.db.prepare("SELECT * FROM request_hook_executions WHERE hook_id = ? ORDER BY created_at ASC").all(MANDIBLE_REBUILD_HOOK_ID) as Record<string, unknown>[];
    const pending: RuntimeCleanupDebt[] = [];
    for (const run of this.mapRuns(rows)) {
      if (!run.runtime_delivery) continue;
      let journal: RuntimeHandoffJournal | null;
      try { journal = await runtime.readRuntimeHandoff(getMandibleHome(), run.request_id, run.id); }
      catch (error) { pending.push({ request_id: run.request_id, reason: error instanceof Error ? error.message : String(error), blockers: [], attempted_at: null }); continue; }
      if (journal?.phase === 'retired' || journal?.attempt?.state !== 'complete' || !journal.attempt.fence || journal.cleanup?.state === 'complete') continue;
      const cleanup = journal.cleanup as { reason?: unknown; blockers?: unknown; attemptedAt?: unknown } | undefined;
      pending.push({ request_id: run.request_id, reason: typeof cleanup?.reason === 'string' ? cleanup.reason : null,
        blockers: Array.isArray(cleanup?.blockers) ? cleanup.blockers : [], attempted_at: typeof cleanup?.attemptedAt === 'number' ? cleanup.attemptedAt : null });
    }
    return pending;
  }

  async prepareRuntimePublication(actor: unknown): Promise<RequestPublicationBlocker | null> {
    const owner = this.runtimeHandoffLock();
    if (!owner) return null;
    const runtime: RuntimeHandoffClient = this.handoffClient ?? await import(new URL('../scripts/runtime-handoff.mjs', import.meta.url).href);
    if (!runtime.closeQuiescentRuntimeHandoff) return lockBlocker(owner);
    const result = await runtime.closeQuiescentRuntimeHandoff(getMandibleHome(), { actor });
    return result.outcome === 'blocked' ? { ...lockBlocker(owner), message: result.reason || runtimeHandoffLockRefusal(owner) } : null;
  }

  async publicationBlocker(inspectOwnership: boolean): Promise<RequestPublicationBlocker | null> {
    const lock = this.runtimeHandoffLock();
    if (lock) return lockBlocker(lock);
    if (!inspectOwnership) return null;
    const inspection = await this.serviceDefinitionInspector(serviceInstallationContext({ home: getMandibleHome() }));
    // A handoff admitted while inspection was in flight still takes priority.
    const currentLock = this.runtimeHandoffLock();
    if (currentLock) return lockBlocker(currentLock);
    const readiness = runtimeHandoffReadiness(inspection);
    return readiness.ok ? null : { code: readiness.refusal.category, message: readiness.refusal.message };
  }

  private recordRuntimeRetirement(run: RequestHookRun): boolean {
    if (run.state === 'complete' || run.state === 'retired') return run.state === 'retired';
    const archived = readRuntimeHandoffRetirement(this.handoffPath(run));
    if (!archived) return false;
    const binding = archived.binding;
    const intent = this.deliveryIntents.get(run.id);
    if (binding.requestId !== run.request_id || binding.executionId !== run.id
        || binding.hookId !== run.hook_id || binding.commandDigest !== run.command_digest
        || intent && (JSON.stringify(binding.publicationEvidence) !== JSON.stringify(intent.publicationEvidence)
          || JSON.stringify(binding.acceptedRelease ?? null) !== JSON.stringify(intent.publication.acceptedRelease ?? null))) {
      throw new Error('Retired runtime handoff differs from its hook execution.');
    }
    const changed = this.db.transaction(() => {
      const result = this.db.prepare("UPDATE request_hook_executions SET state = 'retired' WHERE id = ? AND state IN ('pending', 'running', 'failed')").run(run.id);
      if (!result.changes) return false;
      const request = this.db.prepare('SELECT status FROM requests WHERE id = ?').get(run.request_id) as Pick<MandibleRequest, 'status'>;
      appendRequestLifecycleEvent(this.db, { requestId: run.request_id, eventType: 'revised',
        priorStatus: request.status, nextStatus: request.status, actor: { ...systemAction(), authority_path: 'system' },
        reason: `Reconciled retired runtime handoff for execution ${run.id} from its exact retirement record.`, occurredAt: Date.now() });
      return true;
    }).immediate();
    if (changed) this.cleanupEpoch += 1;
    return changed;
  }

  reconcileRuntimeRetirement(requestId: string): void {
    const run = this.getRun(requestId, MANDIBLE_REBUILD_HOOK_ID);
    if (run) this.recordRuntimeRetirement(run);
  }

  async retireFailedRuntimeHandoff(input: { bindingDigest: string; reason: string }, actor: unknown): Promise<unknown> {
    const runtime: RuntimeHandoffClient = this.handoffClient ?? await import(new URL('../scripts/runtime-handoff.mjs', import.meta.url).href);
    const result = await runtime.retireFailedRuntimeHandoff(getMandibleHome(), { ...input, actor });
    this.cleanupEpoch += 1;
    const retirement = result as { requestId?: string; executionId?: string };
    if (retirement?.requestId && retirement.executionId) this.reconcileRuntimeRetirement(retirement.requestId);
    return result;
  }

  runtimeHandoffOwnsRequest(requestId: string): boolean {
    return this.hasDurableTables() && this.listRuns(requestId).some(run => this.hasRuntimeHandoff(run));
  }

  async runtimeReceiptAccepted(requestId: string): Promise<boolean> {
    const run = this.getRun(requestId, MANDIBLE_REBUILD_HOOK_ID);
    if (!run?.runtime_delivery || run.state !== "complete") return false;
    const runtime: RuntimeHandoffClient = this.handoffClient ?? await import(new URL('../scripts/runtime-handoff.mjs', import.meta.url).href);
    return runtimeObservationAcceptance(run, await this.readDeliveryJournal(runtime, run)) === "accepted";
  }

  async admittedDrainIdentity(requestId: string): Promise<string | null> {
    for (const run of this.listRuns(requestId)) {
      if (!this.hasRuntimeHandoff(run)) continue;
      const runtime: RuntimeHandoffClient = this.handoffClient ?? await import(new URL('../scripts/runtime-handoff.mjs', import.meta.url).href);
      const journal = await runtime.readRuntimeHandoff(getMandibleHome(), requestId, run.id);
      if (!journal || journal.binding.commandDigest !== run.command_digest || journal.binding.executionId !== run.id || journal.binding.requestId !== requestId) continue;
      const identity = runtime.runtimeHandoffDrainIdentity?.(journal);
      if (identity) return identity;
    }
    return null;
  }

  private async readDeliveryJournal(runtime: RuntimeHandoffClient, run: RequestHookRun): Promise<RuntimeHandoffJournal> {
    const reference = run.runtime_delivery;
    if (!reference) throw new Error('This hook has no durable runtime-delivery intent.');
    const journal = await runtime.readRuntimeHandoff(getMandibleHome(), run.request_id, run.id);
    if (!journal) throw new Error(`Referenced runtime delivery journal is unavailable: ${reference.journal}`);
    const binding = journal.binding;
    const intent = this.deliveryIntents.get(run.id)!;
    if (journal.schema !== 'mandible-runtime-handoff@1' || binding.requestId !== run.request_id
        || binding.executionId !== run.id || binding.hookId !== run.hook_id || binding.commandDigest !== run.command_digest
        || JSON.stringify(binding.publicationEvidence) !== JSON.stringify(reference.publicationEvidence)
        || JSON.stringify(binding.acceptedRelease ?? null) !== JSON.stringify(intent.publication.acceptedRelease ?? null)) {
      throw new Error('Referenced runtime delivery journal differs from its durable intent.');
    }
    return journal;
  }

  /**
   * Cleanup children run one at a time and only when they can make progress:
   * on first sight in this daemon, when what blocked the last attempt changed,
   * or when an explicit check asks. Completion belongs to the child and journal.
   */
  private reconcileDeliveryCleanup(runtime: RuntimeHandoffClient, journal: RuntimeHandoffJournal, digest: string, explicit: boolean): Error | undefined {
    if (journal.cleanup?.state === 'complete') { this.cleanupWaits.delete(digest); return; }
    const waiting = this.cleanupWaits.get(digest);
    if (this.cleanupQueued.has(digest)) return waiting?.error;
    if (!runtime.scheduleRuntimeHandoffCleanup || !runtime.runtimeHandoffCleanupWake) return new Error('Runtime delivery cleanup scheduler is unavailable.');
    const before = runtime.runtimeHandoffCleanupWake(journal);
    if (!explicit && waiting && waiting.wake === before && waiting.epoch === this.cleanupEpoch) return waiting.error;
    this.cleanupQueued.add(digest);
    const attempt = async () => {
      try {
        const result = await runtime.scheduleRuntimeHandoffCleanup!(journal);
        if (result.cleanup === 'complete') {
          this.cleanupWaits.delete(digest);
          this.cleanupEpoch += 1;
          return;
        }
        if (result.wake !== before) this.cleanupEpoch += 1;
        this.cleanupWaits.set(digest, { wake: result.wake, epoch: this.cleanupEpoch, error: result.expected ? undefined : new Error(result.reason) });
      } catch (thrown) {
        const error = thrown instanceof Error ? thrown : new Error(String(thrown));
        const busy = (error as { exitCode?: unknown }).exitCode === 75;
        this.cleanupWaits.set(digest, { wake: before, epoch: busy ? -1 : this.cleanupEpoch, error });
      } finally { this.cleanupQueued.delete(digest); }
    };
    this.cleanupQueue = this.cleanupQueue.then(attempt);
    return waiting?.error;
  }

  private async consumeRuntimeDelivery(
    runtime: RuntimeHandoffClient, run: RequestHookRun, journal: RuntimeHandoffJournal,
    adopt: (binding: RuntimePublicationBinding, proof: Awaited<ReturnType<typeof verifyRuntimeHandoffAuthority>>) => Promise<() => void>,
    guard: () => void, explicitCleanupRetry = false,
  ): Promise<RuntimeVerificationResult & { adopted?: boolean; disposalError?: unknown }> {
    if (journal.phase === 'retired') throw new Error('Retired delivery cannot be retried.');
    const current = runtimeHandoffDisposition(journal);
    if (current?.runtime !== 'complete') return { outcome: 'pending',
      reason: journal.attempt?.state === 'failed' ? journal.error || 'The approved update attempt failed.' : 'The approved update attempt is still executing.',
      retainedFailure: journal.attempt?.state === 'failed' };
    const marker = runtimeReceiptAcceptanceMarker(journal);
    if (!marker) throw new Error('Terminal runtime receipt identity is unavailable or corrupt.');
    const acceptance = runtimeObservationAcceptance(run, journal);
    if (acceptance === 'inconsistent') throw new Error('The hook accepted a different terminal runtime receipt.');
    let verifiedReceipt: unknown;
    let adopted = false;
    if (acceptance !== 'accepted') {
      guard();
      const proof = await verifyRuntimeHandoffAuthority(this.db, journal.binding);
      const commitAdoption = await adopt(journal.binding, proof);
      verifiedReceipt = await runtime.verifyRuntimeHandoffReceipt(journal, { probe: true });
      const latestJournal = await this.readDeliveryJournal(runtime, run);
      if (latestJournal.phase === 'retired' || runtimeReceiptAcceptanceMarker(latestJournal) !== marker) throw new Error('Terminal runtime receipt changed during verification.');
      adopted = this.db.transaction(() => {
        guard();
        const latest = this.getRun(run.request_id, run.hook_id);
        if (runtimeObservationAcceptance(latest, latestJournal) === 'accepted') return false;
        if (!latest || latest.id !== run.id || latest.command_digest !== run.command_digest || latest.attempts !== run.attempts
            || latest.state !== run.state || JSON.stringify(latest.runtime_delivery) !== JSON.stringify(run.runtime_delivery)) {
          throw new Error('Runtime hook changed before receipt acceptance.');
        }
        commitAdoption();
        const now = Date.now();
        const changed = this.db.prepare("UPDATE request_hook_executions SET state = 'complete', exit_code = 0, output = ?, finished_at = ?, updated_at = ? WHERE id = ? AND state = ? AND attempts = ? AND command_digest = ?").run(
          truncateOutput(`${latest.output}\n${marker}\n${JSON.stringify(current.receipt)}`), now, now, latest.id, run.state, run.attempts, run.command_digest);
        if (changed.changes !== 1) throw new Error('Runtime receipt compare-and-swap was not applied.');
        return true;
      }).immediate();
    }
    let disposalError: unknown;
    try {
      if (!runtime.runtimeHandoffNeedsAcknowledgment) throw new Error('Runtime delivery release status is unavailable.');
      if (await runtime.runtimeHandoffNeedsAcknowledgment(journal)) {
        await runtime.acknowledgeRuntimeHandoff(journal.binding, { verifiedReceipt, acceptedReceiptDigest: current.receiptDigest });
      }
      disposalError = this.reconcileDeliveryCleanup(runtime, journal, current.receiptDigest!, explicitCleanupRetry);
    } catch (error) { disposalError = error; }
    return { outcome: 'confirmed', adopted, disposalError };
  }

  /**
   * Consume a delivery, observing the request afresh when a write raced the
   * adoption's observation; only the third raced attempt in a row is an error.
   */
  private async consumeObserved(
    runtime: RuntimeHandoffClient, run: RequestHookRun, journal: RuntimeHandoffJournal,
    adopt: (binding: RuntimePublicationBinding, proof: Awaited<ReturnType<typeof verifyRuntimeHandoffAuthority>>) => Promise<() => void>,
  ): Promise<RuntimeVerificationResult & { adopted?: boolean; disposalError?: unknown }> {
    for (let attempt = 0; ; attempt += 1) {
      try { return await this.consumeRuntimeDelivery(runtime, run, journal, adopt, () => {}); }
      catch (error) {
        if ((error as { code?: unknown }).code !== 'lifecycle_conflict' || attempt >= 2) throw error;
      }
    }
  }

  async verifyCurrentRuntimeHandoff(
    request: Pick<MandibleRequest, 'id'>, actor: unknown, guard: () => void,
    adopt: (binding: RuntimePublicationBinding, proof: Awaited<ReturnType<typeof verifyRuntimeHandoffAuthority>>) => Promise<() => void>,
    paintedProof?: string,
  ): Promise<RuntimeVerificationResult> {
    guard();
    if (this.verificationInFlight.has(request.id)) return { outcome: 'pending', reason: 'Runtime verification is already in progress.' };
    this.verificationInFlight.add(request.id);
    try {
      const run = this.getRun(request.id, MANDIBLE_REBUILD_HOOK_ID);
      if (!run?.runtime_delivery) throw new Error('Request has no durable runtime-delivery intent.');
      const runtime: RuntimeHandoffClient = this.handoffClient ?? await import(new URL('../scripts/runtime-handoff.mjs', import.meta.url).href);
      let journal = await this.readDeliveryJournal(runtime, run);
      if (paintedProof && journal.attempt?.state === 'failed') {
        if (!runtime.completePaintedRuntimeHandoff) throw new Error('Painted runtime recovery is unavailable.');
        journal = await runtime.completePaintedRuntimeHandoff(journal, { proof: paintedProof, actor, guard });
      }
      const result = await this.consumeRuntimeDelivery(runtime, run, journal, adopt, guard, true);
      return result.outcome === 'confirmed' ? { outcome: 'confirmed' } : result;
    } catch (error) {
      if (!observationPending(error)) throw error;
      return { outcome: 'pending', reason: error.message };
    } finally { this.verificationInFlight.delete(request.id); }
  }

  private goLiveSuperseded(requestId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM request_go_live_supersessions WHERE request_id = ?").get(requestId);
  }

  /**
   * A recorded go-live supersession ends a fenced terminal delivery as an
   * accepted receipt would: its receipt names an installed root that a later
   * install replaced, so cleanup proceeds on the ledger's record instead.
   */
  private async cleanupSupersededDelivery(
    runtime: RuntimeHandoffClient, run: RequestHookRun, journal: RuntimeHandoffJournal,
    onStuckCleared: (requestId: string) => void | Promise<void>,
  ): Promise<void> {
    const disposalError = this.reconcileDeliveryCleanup(runtime, journal, runtimeHandoffDisposition(journal)!.receiptDigest!, false);
    if (disposalError) throw disposalError;
    const reported = this.reportedHandoffFailures.delete(run.request_id);
    if (reported || !this.supersededDeliveries.has(run.request_id)) {
      this.supersededDeliveries.add(run.request_id);
      await onStuckCleared(run.request_id);
    }
  }

  async reconcileRuntimeHandoffs(
    adopt: (binding: RuntimePublicationBinding, proof: Awaited<ReturnType<typeof verifyRuntimeHandoffAuthority>>) => Promise<() => void>,
    onFailed: (requestId: string, handoffError: string) => void | Promise<void>,
    onStuck: (requestId: string, error: string) => void | Promise<void> = () => {},
    onStuckCleared: (requestId: string) => void | Promise<void> = () => {},
    settleSupersession: (requestId: string) => boolean | Promise<boolean> = () => false,
    scope: RuntimeHandoffReconcileScope = "all",
  ): Promise<string[]> {
    if (this.reconciliationInFlight || !this.hasDurableTables()) return [];
    this.reconciliationInFlight = true;
    const accepted: string[] = [];
    try {
      const runs = scope === "all"
        ? this.mapRuns(this.db.prepare("SELECT * FROM request_hook_executions WHERE hook_id = ? ORDER BY created_at ASC").all(MANDIBLE_REBUILD_HOOK_ID) as Record<string, unknown>[])
        : this.unsettledRebuildRuns();
      for (const run of runs) {
        let failed: string | undefined;
        try {
          if (this.recordRuntimeRetirement(run)) {
            if (this.reportedHandoffFailures.delete(run.request_id)) await onStuckCleared(run.request_id);
            continue;
          }
          if (!run.runtime_delivery) continue;
          const runtime: RuntimeHandoffClient = this.handoffClient ?? await import(new URL('../scripts/runtime-handoff.mjs', import.meta.url).href);
          const journal = await this.readDeliveryJournal(runtime, run);
          if (journal.phase === 'retired') {
            this.recordRuntimeRetirement(run);
            continue;
          }
          if (journal.attempt?.state === 'failed' && run.state !== 'complete') {
            const reason = journal.error?.trim() || 'The approved update attempt failed.';
            const now = Date.now();
            const changed = this.db.prepare("UPDATE request_hook_executions SET state = 'failed', output = ?, finished_at = ?, updated_at = ? WHERE id = ? AND state NOT IN ('complete', 'failed', 'retired')").run(
              truncateOutput(`${run.output}\nRuntime update failed: ${reason}`), now, now, run.id);
            if (changed.changes) { failed = reason; this.cleanupEpoch += 1; }
          } else {
            const current = runtimeHandoffDisposition(journal);
            const supersedable = current?.mutation === 'fenced' && current.runtime === 'complete'
              && runtimeObservationAcceptance(run, journal) === 'unaccepted';
            if (supersedable && this.goLiveSuperseded(run.request_id)) {
              await this.cleanupSupersededDelivery(runtime, run, journal, onStuckCleared);
              continue;
            }
            let result: RuntimeVerificationResult & { adopted?: boolean; disposalError?: unknown };
            try { result = await this.consumeObserved(runtime, run, journal, adopt); }
            catch (error) {
              if (!supersedable || observationPending(error) || !(await settleSupersession(run.request_id))) throw error;
              await this.cleanupSupersededDelivery(runtime, run, journal, onStuckCleared);
              continue;
            }
            if (result.outcome === 'confirmed') {
              if (result.adopted) this.cleanupEpoch += 1;
              const request = this.db.prepare('SELECT merge_finalized_at FROM requests WHERE id = ?').get(run.request_id) as { merge_finalized_at: number | null } | undefined;
              if (result.adopted || request?.merge_finalized_at === null) accepted.push(run.request_id);
              if (result.disposalError) throw result.disposalError;
              if (this.reportedHandoffFailures.delete(run.request_id)) await onStuckCleared(run.request_id);
            }
          }
        } catch (error) {
          if (observationPending(error)) continue;
          const message = error instanceof Error ? error.message : String(error);
          const reported = this.reportedHandoffFailures.get(run.request_id) ?? new Set<string>();
          this.reportedHandoffFailures.set(run.request_id, reported);
          if (!reported.has(failureClass(message))) {
            reported.add(failureClass(message));
            await onStuck(run.request_id, message);
          }
        }
        if (failed) await onFailed(run.request_id, failed);
      }
      return accepted;
    } finally { this.reconciliationInFlight = false; }
  }

  /**
   * Find all enabled hooks matching a given repo name and request type.
   * Matching rules:
   * - repo_pattern "*" matches all repos
   * - Otherwise, exact match against the repo name
   * - request_type must match exactly
   */
  findMatchingHooks(repoName: string | undefined, requestType: RequestType): RequestHook[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM request_hooks
         WHERE enabled = 1
           AND request_type = ?
           AND (repo_pattern = '*' OR repo_pattern = ?)
         ORDER BY position ASC, created_at ASC`
      )
      .all(requestType, repoName ?? "") as Record<string, unknown>[];

    return rows.map(mapHookRow);
  }

  private matchingHooksForRequest(request: MandibleRequest): RequestHook[] {
    return this.findMatchingHooks(request.repo, request.type)
      .filter(hook => hook.id !== MANDIBLE_REBUILD_HOOK_ID || requestChangesBuildInputs(request));
  }

  configuredApprovalHooks(request: MandibleRequest) {
    return this.matchingHooksForRequest(request).map(({ id, command, required, position }) => ({ id, command, required, position }));
  }

  // --- Durable execution state ------------------------------------------------

  private hasDurableTables(): boolean {
    try {
      const row = this.db
        .prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'request_hook_executions'",
        )
        .get() as { present?: number } | undefined;
      return row?.present === 1;
    } catch {
      return false;
    }
  }

  /**
   * Snapshot the matching hooks for this request into durable rows. Idempotent:
   * an existing row for (request, hook) wins, so replanning after a crash
   * adopts the in-progress record and its attempt count rather than resetting
   * the attempt budget. A configured hook gets `REQUEST_HOOK_MAX_ATTEMPTS`;
   * an additional hook carries its own budget.
   */
  planRuns(request: MandibleRequest, additionalHooks: PlannedRequestHook[] = []): RequestHookRun[] {
    if (!this.hasDurableTables()) return [];
    const hooks: PlannedRequestHook[] = [
      ...additionalHooks,
      ...this.matchingHooksForRequest(request).map(hook => ({ ...hook, max_attempts: REQUEST_HOOK_MAX_ATTEMPTS })),
    ];
    const now = Date.now();
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO request_hook_executions (
         id, request_id, hook_id, hook_label, command, command_digest,
         position, required, state, attempts, max_attempts, exit_code, output,
         attempt_history, started_at, finished_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, '', '[]', NULL, NULL, ?, ?)`,
    );
    const plan = this.db.transaction((entries: PlannedRequestHook[]) => {
      for (const hook of entries) {
        insert.run(
          randomUUID(),
          request.id,
          hook.id,
          hook.label,
          hook.command,
          requestHookCommandDigest(hook.command),
          hook.position,
          hook.required ? 1 : 0,
          hook.max_attempts,
          now,
          now,
        );
      }
    });
    plan(hooks);
    return this.listRuns(request.id);
  }

  /** Issue 077f152 — later verified go-lives that contain these requests' merges. */
  goLiveSupersessions(requestIds: string[]): Map<string, RequestGoLiveSupersession> {
    if (requestIds.length === 0 || !this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'request_go_live_supersessions'",
    ).get()) return new Map();
    const rows = this.db.prepare(
      `SELECT request_id, successor_request_id, merge_sha, successor_merge_sha, recorded_at
         FROM request_go_live_supersessions WHERE request_id IN (${requestIds.map(() => "?").join(", ")})`,
    ).all(...requestIds) as Array<RequestGoLiveSupersession & { request_id: string }>;
    return new Map(rows.map(({ request_id, ...supersession }) => [request_id, supersession]));
  }

  listRuns(requestId: string): RequestHookRun[] {
    return this.listRunsForRequests([requestId]).get(requestId) ?? [];
  }

  listRunsForRequests(requestIds: string[]): Map<string, RequestHookRun[]> {
    const runs = new Map<string, RequestHookRun[]>();
    if (requestIds.length === 0 || !this.hasDurableTables()) return runs;
    const rows = this.db.prepare(
      `SELECT * FROM request_hook_executions WHERE request_id IN (${requestIds.map(() => "?").join(", ")})
       ORDER BY position ASC, created_at ASC`,
    ).all(...requestIds) as Record<string, unknown>[];
    for (const run of this.mapRuns(rows)) {
      const group = runs.get(run.request_id) ?? [];
      group.push(run);
      runs.set(run.request_id, group);
    }
    return runs;
  }

  getRun(requestId: string, hookId: string): RequestHookRun | null {
    if (!this.hasDurableTables()) return null;
    const row = this.db
      .prepare("SELECT * FROM request_hook_executions WHERE request_id = ? AND hook_id = ?")
      .get(requestId, hookId) as Record<string, unknown> | undefined;
    return row ? this.mapRuns([row])[0]! : null;
  }

  convergence(requestId: string): RequestConvergence {
    return this.convergenceForRequests([requestId]).get(requestId)!;
  }

  convergenceForRequests(requestIds: string[]): Map<string, RequestConvergence> {
    const runs = this.listRunsForRequests(requestIds);
    const supersessions = this.goLiveSupersessions(requestIds);
    const pending = this.runtimeHandoffLock()?.verification;
    return new Map(requestIds.map(id => {
      const group = runs.get(id) ?? [];
      const superseded = supersessions.get(id);
      const verification = pending && this.projectRuntimeVerification(pending, group);
      const live = superseded
        ? group.map(run => run.hook_id === MANDIBLE_REBUILD_HOOK_ID ? { ...run, state: "complete" as const } : run)
        : group;
      return [id, { state: convergenceStateFromRuns(live), hooks: group.map(summarizeConvergenceRun),
        ...(verification ? { runtime_verification: verification } : {}),
        ...(superseded ? { superseded_by: superseded } : {}) }];
    }));
  }

  private projectRuntimeVerification(pending: NonNullable<RuntimeHandoffLock['verification']>, runs: RequestHookRun[]): RequestRuntimeVerification | null {
    if (pending.hookId !== MANDIBLE_REBUILD_HOOK_ID) return null;
    const run = runs.find(run => run.request_id === pending.requestId && run.id === pending.executionId && run.hook_id === pending.hookId);
    if (!run || run.state === 'complete' || run.command_digest !== pending.commandDigest
        || !run.runtime_delivery) return null;
    return { phase: pending.phase, code: pending.code, reason: pending.reason };
  }

  runtimeVerificationStatus(): { requestId: string; executionId: string; bindingDigest: string; observation: RequestRuntimeVerification } | null {
    const pending = this.runtimeHandoffLock()?.verification;
    if (!pending) return null;
    const run = this.getRun(pending.requestId, pending.hookId);
    const observation = this.projectRuntimeVerification(pending, run ? [run] : []);
    return observation ? { requestId: pending.requestId, executionId: pending.executionId, bindingDigest: pending.bindingDigest, observation } : null;
  }

  /**
   * Request ids with at least one runnable hook row. Used by the daemon's
   * startup and periodic sweeps to resume convergence lost to a crash.
   */
  listRequestIdsWithRunnableHooks(limit = 50): string[] {
    if (!this.hasDurableTables()) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM request_hook_executions
         WHERE state = 'pending'
           AND request_id IN (SELECT id FROM requests WHERE status = 'completed' AND exit_code = 0)
         ORDER BY updated_at ASC`,
      )
      .all() as Record<string, unknown>[];
    // A pending rebuild owned by a runtime handoff is not runnable here: its
    // independent helper converges it, and runPending never spawns it again.
    const ids = new Set<string>();
    for (const run of this.mapRuns(rows)) {
      if (ids.size >= limit) break;
      if (!this.hasRuntimeHandoff(run)) ids.add(run.request_id);
    }
    return [...ids];
  }

  /**
   * Startup-only recovery: every `running` row in the database belongs to a
   * process that no longer exists, because this one has not spawned anything
   * yet. Converts them back to `pending` (or `failed` when the attempt budget
   * is gone) so the resume sweep can pick them up.
   */
  reclaimAllInterruptedRuns(): number {
    if (!this.hasDurableTables()) return 0;
    const rows = this.db
      .prepare("SELECT DISTINCT request_id FROM request_hook_executions WHERE state = 'running'")
      .all() as Array<{ request_id: string }>;
    for (const row of rows) {
      this.reclaimInterruptedRuns(String(row.request_id));
    }
    return rows.length;
  }

  /**
   * A row left `running` means the daemon died while the child was alive. The
   * attempt was already charged (it was persisted before the spawn), so this
   * only decides whether the budget allows another one.
   *
   * Only ever call this for rows that cannot still be running: at daemon
   * startup (a fresh process owns no children) or for a request whose inline
   * execution this process is about to perform. A live `running` row must stay
   * `running`, because that state is what stops a concurrent sweep from
   * spawning a second copy of the same hook.
   */
  reclaimInterruptedRuns(requestId: string): RequestHookRun[] {
    if (!this.hasDurableTables()) return [];
    const now = Date.now();
    for (const run of this.listRuns(requestId)) {
      if (run.state !== "running" || this.hasRuntimeHandoff(run)) continue;
      const history = [...run.attempt_history];
      const last = history[history.length - 1];
      if (!last || last.attempt !== run.attempts) {
        history.push({
          attempt: run.attempts,
          started_at: run.started_at ?? now,
          finished_at: now,
          exit_code: null,
          duration_ms: now - (run.started_at ?? now),
          outcome: "interrupted",
        });
      }
      const exhausted = run.attempts >= run.max_attempts;
      this.db
        .prepare(
          `UPDATE request_hook_executions
           SET state = ?, attempt_history = ?, finished_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          exhausted ? "failed" : "pending",
          JSON.stringify(history),
          exhausted ? now : null,
          now,
          run.id,
        );
    }
    return this.listRuns(requestId);
  }

  /**
   * Grant one more attempt to a terminally failed run so an operator can retry
   * after fixing the host condition. Only the hook command reruns.
   */
  grantRetry(requestId: string, hookId?: string): number {
    if (!this.hasDurableTables()) return 0;
    const now = Date.now();
    if (!hookId || hookId === MANDIBLE_REBUILD_HOOK_ID) this.reconcileRuntimeRetirement(requestId);
    if (this.listRuns(requestId).some(run => run.state === 'retired' && (!hookId || run.hook_id === hookId))) throw new Error('Retired delivery cannot be retried.');
    const runs = this.listRuns(requestId).filter(
      (run) => run.state === "failed" && !this.hasRuntimeHandoff(run) && (!hookId || run.hook_id === hookId),
    );
    for (const run of runs) {
      this.db
        .prepare(
          `UPDATE request_hook_executions
           SET state = 'pending', max_attempts = ?, finished_at = NULL, updated_at = ?
           WHERE id = ? AND state = 'failed'`,
        )
        .run(run.attempts + 1, now, run.id);
    }
    return runs.length;
  }

  /**
   * Execute all matching hooks for a completed request.
   *
   * Hooks run sequentially in position order. If a hook fails, subsequent hooks
   * still run: the merge already succeeded and the queue must not block. The
   * failure is not swallowed — it lives in the durable row and surfaces as
   * `merged / convergence failed`.
   */
  async executeHooks(
    request: MandibleRequest,
    onOutput?: (hookLabel: string, text: string) => void,
    options: { reusePlan?: boolean } = {},
  ): Promise<RequestHookExecutionResult[]> {
    if (!this.hasDurableTables()) {
      // Legacy/partial DBs (old fixtures) keep the pre-27241e6 behaviour rather
      // than losing hook execution entirely.
      const hooks = this.matchingHooksForRequest(request);
      const results: RequestHookExecutionResult[] = [];
      for (const hook of hooks) {
        results.push(await this.spawnHook(hook.id, hook.label, hook.command, request, {
          attempt: 1,
          startedAt: Date.now(),
          executionId: `ephemeral:${hook.id}`,
          onOutput,
        }));
      }
      return results;
    }

    if (!options.reusePlan) this.planRuns(request);
    this.reclaimInterruptedRuns(request.id);
    return this.runPending(request, onOutput);
  }

  /**
   * Run every runnable row for this request, oldest position first. Safe to
   * call repeatedly: rows that are already terminal are skipped, and rows whose
   * attempt budget is exhausted are marked failed rather than retried forever.
   */
  async runPending(
    request: MandibleRequest,
    onOutput?: (hookLabel: string, text: string) => void,
  ): Promise<RequestHookExecutionResult[]> {
    const results: RequestHookExecutionResult[] = [];
    if (!this.hasDurableTables()) return results;

    for (const planned of this.listRuns(request.id)) {
      const run = this.getRun(request.id, planned.hook_id);
      // `running` is deliberately not runnable: it is the marker that some
      // process already spawned this hook, and honouring it is what keeps a
      // concurrent sweep from starting a second copy.
      if (!run || run.state !== "pending" || this.hasRuntimeHandoff(run)) continue;
      if (run.hook_id === MANDIBLE_REBUILD_HOOK_ID && this.recordRuntimeRetirement(run)) continue;
      if (run.attempts >= run.max_attempts) {
        this.markRunFailedExhausted(run);
        continue;
      }
      results.push(await this.runOnce(run, request, onOutput));
    }
    return results;
  }

  private markRunFailedExhausted(run: RequestHookRun): void {
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE request_hook_executions SET state = 'failed', finished_at = COALESCE(finished_at, ?), updated_at = ? WHERE id = ?",
      )
      .run(now, now, run.id);
  }

  /**
   * One attempt against one durable row. The attempt counter and `running`
   * state are committed BEFORE the spawn, so a daemon killed mid-hook leaves
   * evidence that the attempt happened instead of an attempt budget that can
   * be burned forever by crash-looping.
   */
  private async runOnce(
    run: RequestHookRun,
    request: MandibleRequest,
    onOutput?: (hookLabel: string, text: string) => void,
  ): Promise<RequestHookExecutionResult> {
    const attempt = run.attempts + 1;
    const startedAt = Date.now();
    const claimed = this.db
      .prepare(
        `UPDATE request_hook_executions
         SET state = 'running', attempts = ?, started_at = ?, updated_at = ?
         WHERE id = ? AND state = 'pending' AND attempts = ?`,
      )
      .run(attempt, startedAt, startedAt, run.id, run.attempts);
    if (claimed.changes !== 1) throw new Error('Hook execution changed before spawn.');

    const result = await this.spawnHook(run.hook_id, run.hook_label, run.command, request, {
      attempt,
      startedAt,
      executionId: run.id,
      commandDigest: run.command_digest,
      onOutput,
    });

    const finishedAt = Date.now();
    const ok = result.exit_code === 0;
    const history: RequestHookRunAttempt[] = [
      ...run.attempt_history,
      {
        attempt,
        started_at: startedAt,
        finished_at: finishedAt,
        exit_code: result.exit_code,
        duration_ms: result.duration_ms,
        outcome: ok ? "ok" : result.exit_code === null ? "timeout" : "failed",
      },
    ];
    const exhausted = attempt >= run.max_attempts;
    const delivery = this.getRun(request.id, run.hook_id)?.runtime_delivery ?? null;
    const handoffPending = !!delivery;
    const nextState: RequestHookRunState = handoffPending ? "pending" : ok ? "complete" : exhausted ? "failed" : "pending";
    this.db
      .prepare(
        `UPDATE request_hook_executions
         SET state = CASE WHEN state = 'retired' THEN state ELSE ? END, exit_code = ?, output = ?, attempt_history = ?,
             finished_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextState,
        result.exit_code,
        truncateOutput(result.output),
        JSON.stringify(history),
        !handoffPending && (ok || exhausted) ? finishedAt : null,
        finishedAt,
        run.id,
      );
    return { ...result, runtime_delivery: delivery };
  }

  private spawnHook(
    hookId: string,
    hookLabel: string,
    command: string,
    request: MandibleRequest,
    options: {
      attempt: number;
      startedAt: number;
      executionId: string;
      commandDigest?: string;
      onOutput?: (hookLabel: string, text: string) => void;
    },
  ): Promise<RequestHookExecutionResult> {
    const startedAt = Date.now();
    const cwd = request.cwd ?? undefined;
    const timeoutMs = requestHookTimeoutMs(hookId);
    const env = buildRequestHookEnv(
      request,
      {
        hook_id: hookId,
        hook_label: hookLabel,
        attempt: options.attempt,
        execution_id: options.executionId,
        command_digest: options.commandDigest ?? requestHookCommandDigest(command),
        started_at: options.startedAt,
      },
      { db: this.db },
    );

    return new Promise<RequestHookExecutionResult>((resolve) => {
      let output = "";
      let settled = false;

      const child = spawn("bash", ["-c", command], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        // Issue 27241e6 — scrubbed allowlist, never `...process.env`.
        env,
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGTERM");
        setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* already dead */ }
        }, 5000);
        resolve({
          hook_id: hookId,
          label: hookLabel,
          exit_code: null,
          output: output + "\n[hook timed out after " + (timeoutMs / 1000) + "s]",
          duration_ms: Date.now() - startedAt,
        });
      }, timeoutMs);

      const handleChunk = (data: Buffer): void => {
        const text = data.toString("utf8");
        output += text;
        options.onOutput?.(hookLabel, text);
      };

      child.stdout?.on("data", handleChunk);
      child.stderr?.on("data", handleChunk);

      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          hook_id: hookId,
          label: hookLabel,
          exit_code: 1,
          output: output + "\n[hook error: " + error.message + "]",
          duration_ms: Date.now() - startedAt,
        });
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          hook_id: hookId,
          label: hookLabel,
          exit_code: typeof code === "number" ? code : 1,
          output,
          duration_ms: Date.now() - startedAt,
        });
      });
    });
  }

  // --- Deduplicated failure alerts ---------------------------------------------

  /**
   * Record at most one alert per (request, hook), and notify the user of it
   * once. The UNIQUE constraint is the dedup: a second required-hook failure
   * for the same pair updates the detail on the existing alert. No ledger
   * issue is created — a transient host failure is not a repairable defect,
   * and manufacturing an issue for each one is churn.
   */
  recordFailureAlert(request: MandibleRequest, run: RequestHookRun, detail: string): RequestHookAlert | null {
    if (!this.hasDurableTables()) return null;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO request_hook_alerts (
           id, request_id, hook_id, hook_label, session_id, repo, detail,
           created_at, updated_at, acknowledged_at, acknowledged_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT(request_id, hook_id) DO UPDATE SET
           detail = excluded.detail,
           hook_label = excluded.hook_label,
           updated_at = excluded.updated_at`,
      )
      .run(
        randomUUID(),
        request.id,
        run.hook_id,
        run.hook_label,
        request.session_id ?? null,
        request.repo ?? null,
        detail,
        now,
        now,
      );
    const alert = this.getAlert(request.id, run.hook_id);
    if (alert) raiseUserNotification(this.db, { kind: "convergence_failure", id: alert.id }, detail, alert.created_at);
    return alert;
  }

  getAlert(requestId: string, hookId: string): RequestHookAlert | null {
    if (!this.hasDurableTables()) return null;
    const row = this.db
      .prepare("SELECT * FROM request_hook_alerts WHERE request_id = ? AND hook_id = ?")
      .get(requestId, hookId) as Record<string, unknown> | undefined;
    return row ? mapAlertRow(row) : null;
  }

  /** Clear the open alert for a pair that has since converged. */
  resolveAlert(requestId: string, hookId: string): void {
    if (!this.hasDurableTables()) return;
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE request_hook_alerts SET acknowledged_at = ?, acknowledged_by = COALESCE(acknowledged_by, 'convergence'), updated_at = ? WHERE request_id = ? AND hook_id = ? AND acknowledged_at IS NULL",
      )
      .run(now, now, requestId, hookId);
  }

  // --- CRUD ---

  list(): RequestHook[] {
    const rows = this.db
      .prepare("SELECT * FROM request_hooks ORDER BY position ASC, created_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapHookRow);
  }

  get(id: string): RequestHook | null {
    const row = this.db
      .prepare("SELECT * FROM request_hooks WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapHookRow(row) : null;
  }

  create(input: RequestHookInput): RequestHook {
    const now = Date.now();
    const id = randomUUID();
    const withRequired = this.hasRequiredColumn();
    const args: unknown[] = [
      id,
      input.repo_pattern,
      input.request_type,
      input.command,
      input.label,
      input.enabled !== false ? 1 : 0,
      input.position ?? 100,
    ];
    if (withRequired) args.push(input.required === false ? 0 : 1);
    args.push(now, now);
    this.db
      .prepare(
        `INSERT INTO request_hooks
           (id, repo_pattern, request_type, command, label, enabled, builtin, position${withRequired ? ", required" : ""}, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?${withRequired ? ", ?" : ""}, ?, ?)`,
      )
      .run(...args);
    return this.get(id)!;
  }

  update(id: string, fields: Partial<RequestHookInput> & { enabled?: boolean }): RequestHook | null {
    const existing = this.get(id);
    if (!existing) return null;

    const updates: string[] = [];
    const values: unknown[] = [];

    if (fields.repo_pattern !== undefined) {
      updates.push("repo_pattern = ?");
      values.push(fields.repo_pattern);
    }
    if (fields.request_type !== undefined) {
      updates.push("request_type = ?");
      values.push(fields.request_type);
    }
    if (fields.command !== undefined) {
      updates.push("command = ?");
      values.push(fields.command);
    }
    if (fields.label !== undefined) {
      updates.push("label = ?");
      values.push(fields.label);
    }
    if (fields.enabled !== undefined) {
      updates.push("enabled = ?");
      values.push(fields.enabled ? 1 : 0);
    }
    if (fields.position !== undefined) {
      updates.push("position = ?");
      values.push(fields.position);
    }
    if (fields.required !== undefined && this.hasRequiredColumn()) {
      updates.push("required = ?");
      values.push(fields.required ? 1 : 0);
    }

    if (updates.length === 0) return existing;

    updates.push("updated_at = ?");
    values.push(Date.now());
    values.push(id);

    this.db
      .prepare(`UPDATE request_hooks SET ${updates.join(", ")} WHERE id = ?`)
      .run(...values);

    return this.get(id);
  }

  delete(id: string): boolean {
    const existing = this.get(id);
    if (!existing) return false;
    if (existing.builtin) {
      throw new Error("Cannot delete built-in hooks. Disable them instead.");
    }
    this.db.prepare("DELETE FROM request_hooks WHERE id = ?").run(id);
    return true;
  }

  private requiredColumnPresent: boolean | null = null;

  private hasRequiredColumn(): boolean {
    if (this.requiredColumnPresent !== null) return this.requiredColumnPresent;
    try {
      const columns = this.db.prepare("PRAGMA table_info(request_hooks)").all() as Array<{ name: string }>;
      this.requiredColumnPresent = columns.some((column) => column.name === "required");
    } catch {
      this.requiredColumnPresent = false;
    }
    return this.requiredColumnPresent;
  }
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_PERSISTED_OUTPUT_CHARS) return text;
  return `[output truncated to the last ${MAX_PERSISTED_OUTPUT_CHARS} characters]\n` +
    text.slice(text.length - MAX_PERSISTED_OUTPUT_CHARS);
}

function mapHookRow(row: Record<string, unknown>): RequestHook {
  return {
    id: String(row.id),
    repo_pattern: String(row.repo_pattern ?? "*"),
    request_type: String(row.request_type ?? "merge") as RequestType,
    command: String(row.command ?? ""),
    label: String(row.label ?? ""),
    enabled: row.enabled === 1 || row.enabled === true,
    builtin: row.builtin === 1 || row.builtin === true,
    position: typeof row.position === "number" ? row.position : 0,
    // Absent column (pre-v138 fixture) means the pre-27241e6 world, where every
    // hook was implicitly load-bearing.
    required: row.required === undefined ? true : row.required === 1 || row.required === true,
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
  };
}

/** A failure message without its numbers, so a repeating failure reads as one. */
function failureClass(message: string): string {
  return message.replace(/\d+(?:\.\d+)?/g, "#");
}

function mapRunRow(row: Record<string, unknown>, runtimeDelivery: RuntimeDeliveryReference | null): RequestHookRun {
  return {
    id: String(row.id),
    request_id: String(row.request_id),
    hook_id: String(row.hook_id),
    hook_label: String(row.hook_label ?? ""),
    command: String(row.command ?? ""),
    command_digest: String(row.command_digest ?? ""),
    runtime_delivery: runtimeDelivery,
    position: typeof row.position === "number" ? row.position : 0,
    required: row.required === 1 || row.required === true,
    state: String(row.state ?? "pending") as RequestHookRunState,
    attempts: Number(row.attempts ?? 0),
    max_attempts: Number(row.max_attempts ?? REQUEST_HOOK_MAX_ATTEMPTS),
    exit_code: row.exit_code == null ? null : Number(row.exit_code),
    output: String(row.output ?? ""),
    attempt_history: parseAttemptHistory(row.attempt_history),
    started_at: row.started_at == null ? null : Number(row.started_at),
    finished_at: row.finished_at == null ? null : Number(row.finished_at),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
  };
}

function parseAttemptHistory(raw: unknown): RequestHookRunAttempt[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RequestHookRunAttempt[]) : [];
  } catch {
    return [];
  }
}

function mapAlertRow(row: Record<string, unknown>): RequestHookAlert {
  return {
    id: String(row.id),
    request_id: String(row.request_id),
    hook_id: String(row.hook_id),
    hook_label: String(row.hook_label ?? ""),
    session_id: row.session_id == null ? null : String(row.session_id),
    repo: row.repo == null ? null : String(row.repo),
    detail: String(row.detail ?? ""),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    acknowledged_at: row.acknowledged_at == null ? null : Number(row.acknowledged_at),
    acknowledged_by: row.acknowledged_by == null ? null : String(row.acknowledged_by),
  };
}

function lockBlocker(lock: RuntimeHandoffLock): RequestPublicationBlocker {
  return { code: "runtime_handoff_lock", message: runtimeHandoffLockRefusal(lock), owner_request_id: lock.requestId };
}
