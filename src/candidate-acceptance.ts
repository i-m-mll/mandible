/**
 * Candidate acceptance as an approval precondition for runtime self-update
 * merges (issues a09b4d2, 7d83fe5).
 *
 * The daemon runs the candidate's own `scripts/candidate-acceptance.mjs` on the
 * exact retained merge candidate (the pin commit whose parents are the reviewed
 * base and head) and records the outcome bound to that candidate. Approval
 * accepts only a passing record whose pin, tree, base and head equal the request's
 * current candidate, so any base or head movement makes a result stale.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CandidateAcceptancePhase, CandidateAcceptanceProjection } from "./contracts.js";
import { getDaemonLogger } from "./daemon-log.js";
import type { Db } from "./db.js";
import { getMandibleCacheDir, getMandibleHome, getUserHome } from "./platform-paths.js";
import { compactAcceptanceResult, readAcceptanceFailure } from "../scripts/acceptance-result.mjs";
import { ACCEPTANCE_CERTIFICATE_SCHEMA, ACCEPTANCE_RECEIPT_CAPABILITY } from "../scripts/acceptance-certificate.mjs";
import { ACCEPTANCE_CLEANUP_MS, ACCEPTANCE_EXPECTED_TOTAL_MS, ACCEPTANCE_STAGES, acceptanceBackstop, parsePhaseLine, ProgressWatch, scriptIdleMs, stageWarning, totalWarning,
  type AcceptanceBackstop, type AcceptancePhaseEvent, type AcceptancePhaseName } from "../scripts/acceptance-progress.mjs";
import { acceptanceFailure, describeAcceptanceFailure, failureText, sentence, stageActivity } from "../scripts/acceptance-failure.mjs";

import { runSupervisedCommand, type SupervisedCommandFailure } from "../scripts/process-group-supervisor.mjs";
import { acceptanceBuildEnvironment, acceptanceBuildOutputs } from "../scripts/desktop-build-layout.mjs";
import { withOwnedRunLock } from "../scripts/owned-run.mjs";
import { removeInBackground } from "./staged-deletion.js";
import { volumeSpace } from "./free-space.js";
import { reclaimAcceptanceScratch, requireIdleAcceptanceWorkspace } from "../scripts/acceptance-workspace.mjs";

export const CANDIDATE_ACCEPTANCE_INTERRUPTED = failureText("environment", "Acceptance stopped because the Mandible daemon restarted while it was running");

export type CandidateAcceptanceStatus = "running" | "passed" | "failed";

export interface CandidateAcceptanceCandidate {
  pin_sha: string;
  tree_sha: string;
  base_sha: string;
  head_sha: string;
}

export interface CandidateAcceptanceRecord extends CandidateAcceptanceCandidate {
  status: CandidateAcceptanceStatus;
  started_at: number;
  finished_at: number | null;
  error: string | null;
  /** From the stored result; empty while running or when the run stored none. */
  phases: CandidateAcceptancePhase[];
  warnings: string[];
  /** The accepted-release reference a passing run retained. */
  receipt: string | null;
}

export interface CandidateAcceptanceInput {
  repoRoot: string;
  pinSha: string;
  projectId: string;
  workUnitId: string;
  env: NodeJS.ProcessEnv;
  /** Aborted when the run is stopped; the executor stops its owned processes. */
  signal: AbortSignal;
  /** Each stage start and end as the run reaches it. */
  onPhase?: (event: AcceptancePhaseEvent) => void;
}

export interface CandidateAcceptanceOutcome {
  status: "passed" | "failed";
  result: unknown;
  error: string | null;
}

export type CandidateAcceptanceExecutor = (input: CandidateAcceptanceInput) => Promise<CandidateAcceptanceOutcome>;

function subprocessFailureEvidence(error: unknown): Record<string, unknown> | null {
  if (!error || typeof error !== "object" || !("processGroupSettled" in error)) return null;
  const failure = error as SupervisedCommandFailure;
  return { exit_code: failure.exitCode, code: failure.code, signal: failure.signal,
    timed_out: failure.timedOut, aborted: failure.aborted, duration_ms: failure.durationMs,
    ...(failure.hung ? { idle_ms: failure.idleMs, silent_ms: failure.silentMs, last_output_at: failure.lastOutputAt } : {}),
    process_group_settled: failure.processGroupSettled,
    stdout: failure.stdout?.slice(-4096), stderr: failure.stderr?.slice(-4096),
    stdout_truncated: failure.stdoutTruncated || (failure.stdout?.length ?? 0) > 4096,
    stderr_truncated: failure.stderrTruncated || (failure.stderr?.length ?? 0) > 4096 };
}

/** Stored acceptance inputs; the queue overlays its live waiting/running state. */
export interface CandidateAcceptanceRead {
  applies: boolean;
  latest: CandidateAcceptanceRecord | null;
}

function storedPhases(text: string | null): CandidateAcceptancePhase[] {
  const value = text ? JSON.parse(text) as unknown : null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, { status?: unknown; elapsed_ms?: unknown; expected_ms?: unknown }>).map(([name, phase]) => ({
    name, status: phase?.status === "passed" ? "passed" : "failed",
    elapsed_ms: typeof phase?.elapsed_ms === "number" ? phase.elapsed_ms : null,
    expected_ms: typeof phase?.expected_ms === "number" ? phase.expected_ms : null,
  }));
}

function storedWarnings(text: string | null): string[] {
  const value = text ? JSON.parse(text) as unknown : null;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function latestCandidateAcceptances(db: Db, requestIds: string[]): Map<string, CandidateAcceptanceRecord> {
  if (requestIds.length === 0) return new Map();
  const rows = db.prepare(`
    SELECT request_id, pin_sha, tree_sha, base_sha, head_sha, status, started_at, finished_at, error, phases_json, warnings_json, receipt
    FROM (
      SELECT request_id, pin_sha, tree_sha, base_sha, head_sha, status, started_at, finished_at, error,
        CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.phases') END AS phases_json,
        CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.receipt') END AS receipt,
        CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.warnings') END AS warnings_json,
        ROW_NUMBER() OVER (PARTITION BY request_id ORDER BY started_at DESC, rowid DESC) AS rank
      FROM request_candidate_acceptances WHERE request_id IN (${requestIds.map(() => "?").join(", ")})
    ) WHERE rank = 1
  `).all(...requestIds) as Array<Omit<CandidateAcceptanceRecord, "phases" | "warnings" | "receipt"> & { request_id: string; phases_json: string | null; warnings_json: string | null; receipt: unknown }>;
  return new Map(rows.map(({ request_id, phases_json, warnings_json, receipt, ...record }) => [request_id,
    { ...record, phases: storedPhases(phases_json), warnings: storedWarnings(warnings_json), receipt: typeof receipt === "string" ? receipt : null }]));
}

export function latestCandidateAcceptance(db: Db, requestId: string): CandidateAcceptanceRecord | null {
  return latestCandidateAcceptances(db, [requestId]).get(requestId) ?? null;
}

export const ACCEPTED_PACKAGE_RELEASED = "Its accepted package is no longer retained, so the candidate needs acceptance again.";

/**
 * The request view's acceptance state for one request's current candidate.
 * `open` means a run of it is waiting or running; `live` is that run's
 * phases so far. `deferred` is why a run of it waits for free space.
 * `packageReleased` says a passing run's package is gone: it no longer passes.
 */
export function candidateAcceptanceProjection(
  record: CandidateAcceptanceRecord | null,
  candidate: CandidateAcceptanceCandidate | null,
  open: boolean,
  live: CandidateAcceptancePhase[] = [],
  { deferred = null, packageReleased = () => false }: { deferred?: string | null; packageReleased?: (receipt: string | null) => boolean } = {},
): CandidateAcceptanceProjection {
  const current = record && candidate && record.pin_sha === candidate.pin_sha && record.tree_sha === candidate.tree_sha
    && record.base_sha === candidate.base_sha && record.head_sha === candidate.head_sha ? record : null;
  const none = { warnings: [], phases: [] };
  if (open) return { state: "running", reason: null, started_at: current?.status === "running" ? current.started_at : null, finished_at: null, warnings: [], phases: live };
  if (deferred !== null) return { state: "none", reason: deferred, started_at: null, finished_at: null, ...none };
  if (!record) return { state: "none", reason: null, started_at: null, finished_at: null, ...none };
  if (!current) {
    return { state: "stale", reason: `It ran for base ${record.base_sha.slice(0, 12)} and head ${record.head_sha.slice(0, 12)}, not the current candidate.`,
      started_at: record.started_at, finished_at: record.finished_at, ...none };
  }
  if (current.status === "passed" && packageReleased(current.receipt)) {
    return { state: "stale", reason: ACCEPTED_PACKAGE_RELEASED, started_at: current.started_at, finished_at: current.finished_at, ...none };
  }
  return { state: current.status, reason: current.error, started_at: current.started_at, finished_at: current.finished_at,
    ...(current.status === "running" ? none : { warnings: current.warnings, phases: current.phases }) };
}

/** Null when the current candidate passed; otherwise why approval refuses. */
export function candidateAcceptanceRefusal(acceptance: CandidateAcceptanceProjection, requestId: string): string | null {
  const run = `\`mandible request acceptance run ${requestId.slice(0, 8)}\``;
  switch (acceptance.state) {
    case "passed": return null;
    case "running": return "Candidate acceptance of this exact candidate is in progress. Approve after it passes.";
    case "failed": return `Candidate acceptance of this exact candidate failed. ${sentence(acceptance.reason ?? "It recorded no reason.")} To run it again: ${run}.`;
    case "stale": return acceptance.reason === ACCEPTED_PACKAGE_RELEASED ? ACCEPTED_PACKAGE_RELEASED
      : `The recorded candidate acceptance was for a different candidate. ${acceptance.reason} Run ${run} for the current candidate.`;
    case "none": return acceptance.reason
      ? `Runtime self-update approval requires a passing candidate acceptance of the exact candidate merge. ${sentence(acceptance.reason)}`
      : `Runtime self-update approval requires a passing candidate acceptance of the exact candidate merge, and none has run. Run ${run}.`;
  }
}

type AcceptanceJob = { candidate: CandidateAcceptanceCandidate; input: () => Omit<CandidateAcceptanceInput, "signal"> };

/**
 * Whether a run may start now: null admits it; otherwise why it does not fit.
 * A run that does not fit is deferred, not failed: a shortfall is no verdict
 * on the candidate.
 */
export type CandidateAcceptanceAdmission = () => Promise<string | null>;

/**
 * Runs acceptance one at a time, because every run uses the same checkout.
 * Runs wait in memory; a durable row exists only once a run starts. A run
 * that admission defers waits, without a row, until `retryDeferred`.
 */
export class CandidateAcceptanceRuns {
  private chain: Promise<void> = Promise.resolve();
  private readonly waiting = new Map<string, AcceptanceJob>();
  private readonly deferred = new Map<string, AcceptanceJob & { reason: string }>();
  private admitting = false;
  private active: { requestId: string; pinSha: string; recordId: string; controller: AbortController; phases: Map<string, { status: AcceptancePhaseEvent["status"]; started_at: number; elapsed_ms: number | null }> } | null = null;
  private stopped = false;
  private paused = false;

  constructor(
    private readonly db: Db,
    private readonly executor: CandidateAcceptanceExecutor,
    private readonly now: () => number,
    private readonly changed: (requestId: string) => void,
    /** Capture live authority before execution; reconcile synchronously inside the verdict transaction. */
    private readonly prepareFinalization?: (requestId: string, candidate: CandidateAcceptanceCandidate) => (recordId: string) => void,
    private readonly admission?: CandidateAcceptanceAdmission,
    /** Told why runs are deferred, or null once none is. */
    private readonly shortfall?: (reason: string | null) => void,
  ) {}

  /** Why the request's run of exactly this pin is deferred, or null. */
  deferral(requestId: string, pinSha: string): string | null {
    const job = this.deferred.get(requestId);
    return job?.candidate.pin_sha === pinSha ? job.reason : null;
  }

  /**
   * Offer every deferred run admission again, after space may have been
   * freed. Not while a run is being admitted: admission's own eviction pass
   * would otherwise retry the runs it just deferred, without end.
   */
  retryDeferred(): void {
    if (this.stopped || this.paused || this.admitting) return;
    for (const [requestId, job] of this.deferred) {
      if (this.waiting.has(requestId)) continue;
      this.waiting.set(requestId, job);
      this.schedule(requestId);
    }
  }

  private reportShortfall(): void {
    this.shortfall?.([...this.deferred.values()].at(-1)?.reason ?? null);
  }

  /** Fail the rows a previous daemon left running; a restart interrupted them. */
  start(): void {
    this.db.prepare("UPDATE request_candidate_acceptances SET status = 'failed', finished_at = ?, error = ? WHERE status = 'running'")
      .run(this.now(), CANDIDATE_ACCEPTANCE_INTERRUPTED);
  }

  /** The running run's phases so far. */
  livePhases(requestId: string): CandidateAcceptancePhase[] {
    if (this.active?.requestId !== requestId) return [];
    return [...this.active.phases].map(([name, phase]) => {
      const expected_ms = ACCEPTANCE_STAGES[name as AcceptancePhaseName]?.expectedMs ?? null;
      return phase.status === "running" ? { name, status: phase.status, started_at: phase.started_at, expected_ms }
        : { name, status: phase.status, elapsed_ms: phase.elapsed_ms, expected_ms };
    });
  }

  running() {
    const active = this.active;
    return active && { request_id: active.requestId, acceptance_id: active.recordId, phases: this.livePhases(active.requestId) };
  }

  private phase(requestId: string, event: AcceptancePhaseEvent): void {
    const active = this.active;
    if (active?.requestId !== requestId) return;
    const previous = active.phases.get(event.name);
    const startedAt = event.status === "running" || !previous ? this.now() - (event.elapsed_ms ?? 0) : previous.started_at;
    active.phases.set(event.name, { status: event.status, started_at: startedAt, elapsed_ms: event.elapsed_ms });
    getDaemonLogger()("info", "request_candidate_acceptance_phase", { subsystem: "request", request_id: requestId,
      phase: event.name, status: event.status, elapsed_ms: event.elapsed_ms, expected_ms: ACCEPTANCE_STAGES[event.name as AcceptancePhaseName]?.expectedMs ?? null });
    this.changed(requestId);
  }

  /** Whether a run of exactly this pin is waiting or running for the request. */
  isOpen(requestId: string, pinSha: string): boolean {
    return this.waiting.get(requestId)?.candidate.pin_sha === pinSha || (this.active?.requestId === requestId && this.active.pinSha === pinSha);
  }

  /**
   * Run acceptance of the request's candidate after any earlier run, replacing
   * the request's previous run. `input` is resolved when the run starts; if it
   * throws, the run fails with that reason.
   */
  enqueue(requestId: string, candidate: CandidateAcceptanceCandidate, input: () => Omit<CandidateAcceptanceInput, "signal">): void {
    this.abort(requestId, "Acceptance stopped because the request's candidate changed; the run of the new candidate replaces this one.");
    this.waiting.set(requestId, { candidate, input });
    this.schedule(requestId);
  }

  /** Schedule waiting isolated runs after the current run. */
  resume(): void {
    this.paused = false;
    for (const requestId of this.waiting.keys()) this.schedule(requestId);
  }

  pauseForRestart(): Promise<void> {
    this.paused = true;
    this.active?.controller.abort();
    return this.chain;
  }

  private schedule(requestId: string): void {
    this.chain = this.chain.then(() => this.next(requestId)).catch((error: unknown) => {
      getDaemonLogger()("error", "request_candidate_acceptance_crashed", { subsystem: "request", request_id: requestId, error: String(error) });
    });
  }

  /** Drop the request's waiting run and fail its running one with `reason`. */
  abort(requestId: string, reason: string): void {
    this.waiting.delete(requestId);
    if (this.deferred.delete(requestId)) this.reportShortfall();
    const active = this.active;
    if (active?.requestId !== requestId) return;
    this.active = null;
    active.controller.abort();
    this.finish(requestId, active.recordId, { status: "failed", result: null, error: reason });
  }

  /** Stop without recording; the next daemon start records the interrupted run. Settles when it has stopped. */
  stop(): Promise<void> {
    this.stopped = true;
    this.waiting.clear();
    this.deferred.clear();
    this.active?.controller.abort();
    return this.chain;
  }

  /** Settles when every run enqueued so far has finished. */
  idle(): Promise<void> {
    return this.chain;
  }

  private async next(requestId: string): Promise<void> {
    const job = this.waiting.get(requestId);
    if (!job || this.stopped || this.paused) return;
    let shortfall: string | null = null;
    this.admitting = true;
    try { shortfall = this.admission ? await this.admission() : null; }
    finally { this.admitting = false; }
    if (this.waiting.get(requestId) !== job || this.stopped || this.paused) return;
    this.waiting.delete(requestId);
    const announced = this.deferred.has(requestId);
    if (shortfall !== null) {
      this.deferred.set(requestId, { candidate: job.candidate, input: job.input, reason: shortfall });
      this.reportShortfall();
      getDaemonLogger()("warn", "request_candidate_acceptance_deferred", { subsystem: "request", request_id: requestId, reason: shortfall });
      if (!announced) this.changed(requestId);
      return;
    }
    this.deferred.delete(requestId);
    if (announced) this.reportShortfall();
    const { candidate } = job;
    const recordId = randomUUID();
    const startedAt = this.now();
    this.db.prepare(
      `INSERT INTO request_candidate_acceptances (id, request_id, pin_sha, tree_sha, base_sha, head_sha, status, started_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
    ).run(recordId, requestId, candidate.pin_sha, candidate.tree_sha, candidate.base_sha, candidate.head_sha, startedAt);
    const controller = new AbortController();
    this.active = { requestId, pinSha: candidate.pin_sha, recordId, controller, phases: new Map() };
    this.changed(requestId);
    let finalize: ((recordId: string) => void) | undefined;
    const outcome = await Promise.resolve().then(async () => {
      if (controller.signal.aborted) return { status: "failed" as const, result: null, error: "Acceptance stopped." };
      finalize = this.prepareFinalization?.(requestId, candidate);
      const input = job.input();
      return this.executor({ ...input, env: { ...input.env, MANDIBLE_ACCEPTANCE_ID: recordId, MANDIBLE_ACCEPTANCE_REQUEST: requestId,
        [ACCEPTANCE_RECEIPT_CAPABILITY]: ACCEPTANCE_CERTIFICATE_SCHEMA,
        MANDIBLE_ACCEPTANCE_STARTED_AT: String(startedAt),
        MANDIBLE_ACCEPTANCE_TREE: candidate.tree_sha, MANDIBLE_ACCEPTANCE_BASE: candidate.base_sha, MANDIBLE_ACCEPTANCE_HEAD: candidate.head_sha },
        signal: controller.signal, onPhase: event => this.phase(requestId, event) });
    })
      .catch((error: unknown): CandidateAcceptanceOutcome => ({ status: "failed", result: subprocessFailureEvidence(error) ? { subprocess: subprocessFailureEvidence(error) } : null, error: error instanceof Error ? error.message : String(error) }));
    this.active = null;
    this.finish(requestId, recordId, this.paused && controller.signal.aborted
      ? { status: "failed", result: null, error: CANDIDATE_ACCEPTANCE_INTERRUPTED }
      : withTotalWarning(outcome, this.now() - startedAt), finalize);
  }

  private finish(requestId: string, recordId: string, outcome: CandidateAcceptanceOutcome, finalize?: (recordId: string) => void): void {
    if (this.stopped) return;
    let result: string | null;
    try { result = outcome.result == null ? null : JSON.stringify(compactAcceptanceResult(outcome.result as Record<string, unknown>)); }
    catch (error) {
      result = null;
      outcome = { status: 'failed', result: null, error: failureText('environment', `The acceptance result could not be stored: ${error instanceof Error ? error.message : String(error)}`) };
    }
    const close = this.db.prepare(
      "UPDATE request_candidate_acceptances SET status = ?, finished_at = ?, result_json = ?, error = ? WHERE id = ? AND status = 'running'",
    );
    let closed: boolean;
    try {
      closed = this.db.transaction(() => {
        const changed = close.run(outcome.status, this.now(), result, outcome.error, recordId).changes === 1;
        // The receipt selection and lifecycle revision commit with the verdict.
        // A replay of an already terminal row must not revise the request.
        if (changed && outcome.status === 'passed') finalize?.(recordId);
        if (changed) this.db.prepare("UPDATE request_candidate_acceptances SET finished_at = ? WHERE id = ?").run(this.now(), recordId);
        return changed;
      })();
    } catch (error) {
      closed = close.run('failed', this.now(), result,
        failureText('environment', `Acceptance finished, but recording its verdict on the request failed: ${error instanceof Error ? error.message : String(error)}`), recordId).changes === 1;
    }
    if (closed) this.changed(requestId);
  }
}

/** A passing run that took longer than the expected total, checkout included, gets the whole-run warning. */
function withTotalWarning(outcome: CandidateAcceptanceOutcome, elapsedMs: number): CandidateAcceptanceOutcome {
  if (outcome.status !== "passed" || elapsedMs <= ACCEPTANCE_EXPECTED_TOTAL_MS || !outcome.result || typeof outcome.result !== "object") return outcome;
  const result = outcome.result as { warnings?: unknown };
  return { ...outcome, result: { ...result, warnings: [...(Array.isArray(result.warnings) ? result.warnings : []), totalWarning(elapsedMs)] } };
}

export function acceptanceCheckoutPath(): string {
  return path.join(getMandibleCacheDir(), "acceptance", "checkout");
}

function prepareAcceptanceCheckoutPath(): string {
  const home = getUserHome();
  const checkout = acceptanceCheckoutPath();
  const relative = path.relative(home, path.dirname(checkout));
  let directory = fs.realpathSync(home);
  for (const part of relative.split(path.sep)) {
    directory = path.join(directory, part);
    try { fs.mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!fs.lstatSync(directory).isDirectory()) {
      throw acceptanceFailure("environment", `The acceptance checkout parent at ${directory} must be a canonical directory`);
    }
  }
  return path.join(directory, path.basename(checkout));
}

const checkoutIdleMs = ACCEPTANCE_STAGES.checkout.idleMs!;

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal, timeout?: number): Promise<string> {
  const { stdout, stdoutTruncated } = await runSupervisedCommand("git", args, { cwd, env: { ...env, GIT_OPTIONAL_LOCKS: "0" }, capture: true, idleMs: checkoutIdleMs, timeout, graceMs: 750, maxBuffer: 4 * 1024 * 1024, signal });
  if (stdoutTruncated) throw new Error(`Git ${args[0]} output exceeded the acceptance limit.`);
  return stdout.trim();
}

/** How long acceptance waits for a submodule's remote to answer whether it has a pinned commit. */
const REMOTE_PROBE_MS = 20_000;

type SubmodulePin = { path: string; sha: string; remote: string };

/** The host of a remote URL, or the URL itself when it names a local path. */
function remoteHost(url: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)/i.exec(url)?.[1] ?? /^(?:[^@/]+@)?([^:/]+):(?!\/)/.exec(url)?.[1] ?? url;
}

/**
 * Explain why `git submodule update --init` failed: find each pinned commit
 * missing locally, at any depth, and ask its submodule's remote for it.
 */
async function submoduleUpdateFailure(checkout: string, env: NodeJS.ProcessEnv, signal: AbortSignal, exitCode: number | null) {
  const probeEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  const lacking: SubmodulePin[] = [];
  const unreachable: SubmodulePin[] = [];
  const rethrowStopped = (error: SupervisedCommandFailure) => { if (error.aborted || hasUnsettledGroup(error)) throw error; };
  const answers = async (run: () => Promise<unknown>) => run().then(() => true, (error: SupervisedCommandFailure) => { rethrowStopped(error); return false; });
  const missingPins = async (directory: string, prefix: string): Promise<SubmodulePin[]> => {
    const gitmodules = path.join(directory, ".gitmodules");
    if (!fs.existsSync(gitmodules)) return [];
    const names = new Map((await git(directory, ["config", "-f", gitmodules, "--get-regexp", "^submodule\\..*\\.path$"], env, signal).catch(() => ""))
      .split("\n").filter(Boolean).map(line => {
        const [key, ...value] = line.split(" ");
        return [value.join(" "), key.slice("submodule.".length, -".path".length)] as const;
      }));
    const missing: SubmodulePin[] = [];
    for (const line of (await git(directory, ["ls-files", "--stage", "-z"], env, signal)).split("\0")) {
      const match = /^160000 ([0-9a-f]+) \d\t(.+)$/.exec(line);
      const name = match && names.get(match[2]);
      if (!match || !name) continue;
      const [, sha, relative] = match;
      const moduleDir = path.resolve(directory, await git(directory, ["rev-parse", "--git-path", `modules/${name}`], env, signal));
      const present = fs.existsSync(moduleDir)
        && await answers(() => git(directory, [`--git-dir=${moduleDir}`, "cat-file", "-e", `${sha}^{commit}`], env, signal));
      if (present) {
        if (fs.existsSync(path.join(directory, relative, ".git"))) missing.push(...await missingPins(path.join(directory, relative), `${prefix}${relative}/`));
        continue;
      }
      const remote = await git(directory, ["config", "--get", `submodule.${name}.url`], env, signal).catch(() => "");
      if (remote) missing.push({ path: `${prefix}${relative}`, sha, remote });
    }
    return missing;
  };
  for (const pin of await missingPins(checkout, "")) {
    const tips = await git(checkout, ["ls-remote", "--", pin.remote], probeEnv, signal, REMOTE_PROBE_MS)
      .catch((error: SupervisedCommandFailure) => { rethrowStopped(error); return null; });
    if (tips === null) { unreachable.push(pin); continue; }
    if (tips.split("\n").some(line => line.startsWith(`${pin.sha}\t`))) continue;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-submodule-probe-"));
    try {
      await git(scratch, ["init", "-q", "--bare"], env, signal);
      const fetched = await answers(() => git(scratch, ["fetch", "-q", "--depth=1", "--no-tags", "--", pin.remote, pin.sha], probeEnv, signal, REMOTE_PROBE_MS));
      if (!fetched) lacking.push(pin);
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }
  const describe = (pins: SubmodulePin[], verb: string) => pins.map(pin => `${pin.path} is pinned to ${pin.sha.slice(0, 8)}, which its remote at ${remoteHost(pin.remote)} ${verb}`).join("; ");
  if (lacking.length) {
    return acceptanceFailure("candidate", `${describe(lacking, "does not have")}. Publish ${lacking.length === 1 ? "that commit" : "those commits"} to ${lacking.length === 1 ? "its remote" : "their remotes"}`,
      { lacking: lacking.map(({ path, sha, remote }) => ({ path, sha, remote: remoteHost(remote) })) });
  }
  if (unreachable.length) {
    return acceptanceFailure("environment", `Checking out the candidate's pinned submodules failed: ${unreachable.map(pin => `the remote of ${pin.path} at ${remoteHost(pin.remote)}`).join(" and ")} could not be reached`);
  }
  return acceptanceFailure("either", `Checking out the candidate's pinned submodules (git submodule update --init) failed with exit code ${exitCode}. A pinned commit its remote does not have points at the branch; a network problem points at the environment.`);
}

function hasUnsettledGroup(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return ("processGroupSettled" in error && error.processGroupSettled === false)
    || ("cause" in error && hasUnsettledGroup(error.cause));
}

class AcceptanceWorkspace {
  /** Set once the checkout is bound to its registration in this repository. */
  private bound: { identity: fs.Stats; gitCommonDir: string } | null = null;
  private producersSettled = true;

  constructor(readonly checkout: string, private readonly input: CandidateAcceptanceInput) {}

  async prepare(signal: AbortSignal): Promise<void> {
    requireIdleAcceptanceWorkspace(path.dirname(this.checkout));
    const { repoRoot, pinSha, env } = this.input;
    const registrations = await git(repoRoot, ["worktree", "list", "--porcelain", "-z"], env, signal);
    const registration = registrations.split("\0\0").map(record => record.split("\0"))
      .find(fields => fields[0] === `worktree ${this.checkout}`);
    const existing = fs.lstatSync(this.checkout, { throwIfNoEntry: false });
    const detachedUnlocked = registration?.includes("detached") && !registration.some(field => /^locked(?: |$)/.test(field));
    if ((registration && !detachedUnlocked) || (existing && (!existing.isDirectory() || !detachedUnlocked))) {
      throw acceptanceFailure("environment", `The acceptance checkout at ${this.checkout} is not an unlocked detached worktree of this repository`);
    }
    if (!existing) {
      if (registration) {
        if (!registration.some(field => /^prunable(?: |$)/.test(field))) {
          throw acceptanceFailure("environment", `Git has not marked the missing acceptance checkout at ${this.checkout} as prunable`);
        }
        await git(repoRoot, ["worktree", "remove", "--force", this.checkout], env, signal);
      }
      await git(repoRoot, ["worktree", "add", "--detach", this.checkout, pinSha], env, signal);
    }
    const common = fs.realpathSync(await git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], env, signal));
    const gitDirectory = fs.realpathSync(await git(this.checkout, ["rev-parse", "--absolute-git-dir"], env, signal));
    if (path.dirname(gitDirectory) !== path.join(common, "worktrees")
        || fs.realpathSync(path.resolve(gitDirectory, fs.readFileSync(path.join(gitDirectory, "gitdir"), "utf8").trim())) !== path.join(this.checkout, ".git")) {
      throw acceptanceFailure("environment", `Git does not bind ${this.checkout} to the acceptance worktree registration in this repository`);
    }
    const identity = fs.lstatSync(this.checkout);
    if (fs.statSync(common).dev !== identity.dev) {
      throw acceptanceFailure("environment", `The acceptance checkout at ${this.checkout} and the repository's Git directory at ${common} are on different volumes, so acceptance cannot move its build outputs out of the checkout`);
    }
    this.bound = { identity, gitCommonDir: common };
    if (existing) {
      this.removeBuildOutputs(common);
      await git(this.checkout, ["checkout", "--detach", "--force", pinSha], env, signal);
      await git(this.checkout, ["clean", "-ffd"], env, signal);
    }
    await git(this.checkout, ["submodule", "update", "--init", "--force", "--recursive"], env, signal).catch(async (error: SupervisedCommandFailure) => {
      if (error.code === "HUNG" || error.aborted || error.exitCode == null) throw error;
      throw await submoduleUpdateFailure(this.checkout, env, signal, error.exitCode);
    });
    await git(this.checkout, ["submodule", "foreach", "--quiet", "--recursive", "git clean -ffdx"], env, signal);
  }

  /** Stage the build outputs out of the checkout; their deletion finishes in the background and decides nothing. */
  private removeBuildOutputs(gitCommonDir: string): void {
    removeInBackground(gitCommonDir, "acceptance", acceptanceBuildOutputs(this.checkout).map(relative => path.join(this.checkout, relative)));
  }

  observeFailure(error: unknown): void {
    if (hasUnsettledGroup(error)) this.producersSettled = false;
  }

  async cleanup(): Promise<string | null> {
    if (!this.producersSettled) return "An acceptance process group did not settle before checkout cleanup.";
    const recordId = this.input.env.MANDIBLE_ACCEPTANCE_ID;
    if (recordId) {
      const error = await reclaimAcceptanceScratch(path.dirname(this.checkout), recordId, this.input.env.MANDIBLE_HOME ?? getMandibleHome());
      if (error) return error;
    }
    if (!this.bound) return null;
    const { identity, gitCommonDir } = this.bound;
    try {
      const current = fs.lstatSync(this.checkout);
      if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error("The acceptance checkout changed during the run.");
      }
      this.removeBuildOutputs(gitCommonDir);
      return null;
    } catch (error) {
      return `Could not remove the generated acceptance checkout outputs: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
}

export interface AcceptanceCommandCompletion {
  code: number | null; stdout: string; stderr: string; failure: string | null;
  diagnostics: Record<string, unknown> | null;
}

export function candidateAcceptanceOutcome(pin: string, run: AcceptanceCommandCompletion,
  checkpoint: { result: Record<string, unknown> | null; error: string | null }): CandidateAcceptanceOutcome {
  const parse = (text: string): Record<string, unknown> | null => {
    try { const value = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; }
    catch { return null; }
  };
  const parsed = parse(run.stdout.trim()) ?? parse(run.stderr.trim().split('\n').at(-1) ?? '');
  const primary = (run.failure || run.code !== 0 || parsed?.status !== 'passed' || parsed.candidate !== pin) && checkpoint.result ? checkpoint.result : parsed;
  const secondary = [checkpoint.error, run.failure, primary !== parsed && typeof parsed?.error === 'string' ? parsed.error : null].filter((text): text is string => !!text);
  const result = primary || run.diagnostics || secondary.length ? { ...primary,
    ...(run.failure ? { subprocess: run.diagnostics } : {}), ...(secondary.length ? { secondary_errors: secondary } : {}) } : null;
  if (!run.failure && run.code === 0 && parsed?.status === 'passed' && parsed.candidate === pin) return { status: 'passed', result, error: null };
  const stderr = run.stderr.trim().split('\n').slice(-5).join('\n');
  const reason = (typeof primary?.error === 'string' && primary.error)
    || (typeof primary?.cleanup_error === 'string' && describeAcceptanceFailure(new Error(primary.cleanup_error), 'finalization').text)
    || (run.failure && failureText('either', `The acceptance run ended without reporting a result: ${run.failure}`))
    || (secondary[0] && failureText('either', secondary[0]))
    || (parsed?.status === 'passed' && failureText('environment', `Acceptance reported a pass for commit ${String(parsed.candidate)}, not for the candidate ${pin}, so the pass does not count`))
    || failureText('either', `The acceptance run exited with code ${run.code} without reporting a result${stderr ? `; its last output was: ${stderr}` : ''}`);
  return { status: 'failed', result, error: reason };
}

/** Reset the persistent acceptance checkout to the exact pin and install its dependencies. */
async function prepareAcceptanceCheckout(input: CandidateAcceptanceInput, workspace: AcceptanceWorkspace, signal: AbortSignal): Promise<{ runtime: string; env: NodeJS.ProcessEnv }> {
  const { checkout } = workspace;
  await workspace.prepare(signal);
  const checkedOut = await git(checkout, ["rev-parse", "HEAD"], input.env, signal);
  if (checkedOut !== input.pinSha) throw acceptanceFailure("environment", `The acceptance checkout is at commit ${checkedOut} after checking out the candidate ${input.pinSha}.`, { checked_out: checkedOut, candidate: input.pinSha });
  const { stdout: runtimeOut } = await runSupervisedCommand("/bin/sh", [path.join(checkout, "scripts", "bun-runtime.sh")], { cwd: checkout, env: input.env, capture: true, idleMs: checkoutIdleMs, graceMs: 750, signal });
  const runtime = runtimeOut.trim();
  // The candidate's own canonical runtime PATH: pinned runtime and checkout
  // CLI, then native macOS tools (a Homebrew `xattr` breaks app bundling),
  // then Cargo and the inherited hook PATH.
  const { stdout: runtimePath } = await runSupervisedCommand(runtime, [path.join(checkout, "scripts", "runtime-environment-path.mjs"), runtime, checkout], { cwd: checkout, env: input.env, capture: true, idleMs: checkoutIdleMs, graceMs: 750, signal });
  const env = { ...acceptanceBuildEnvironment(input.env), MANDIBLE_RUNTIME: runtime, PATH: runtimePath.trim() };
  await runSupervisedCommand(runtime, ["install", "--frozen-lockfile"], { cwd: checkout, env, capture: true, idleMs: checkoutIdleMs, graceMs: 750, maxBuffer: 16 * 1024 * 1024, signal })
    .catch((error: SupervisedCommandFailure) => {
      if (error.code === "HUNG" || error.aborted || error.exitCode == null) throw error;
      throw acceptanceFailure("either", `Installing the candidate's dependencies (bun install --frozen-lockfile) failed with exit code ${error.exitCode}. A lockfile that does not match package.json points at the branch; a network or registry problem points at the environment.`);
    });
  return { runtime, env };
}

/**
 * Run one acceptance command under the run-wide backstop. When the backstop
 * fires, the command is aborted and reaped like any other failure, and the
 * failure is the backstop's, naming the stage the run was in.
 */
export async function runAcceptanceCommand<T>(backstop: AcceptanceBackstop, command: (signal: AbortSignal) => Promise<T>): Promise<T> {
  try { return await command(backstop.signal); }
  catch (error) { throw backstop.explain(error); }
}

/**
 * The executor's watch over the acceptance script's output. Each phase line
 * the script prints sets the silence the script may keep to that phase's hung
 * threshold, and is handed to `onPhase`.
 */
export function acceptanceScriptWatch(onPhase: (event: AcceptancePhaseEvent) => void, now: () => number = Date.now):
  { watch: ProgressWatch; onOutput: (chunk: Buffer, stream: "stdout" | "stderr") => void } {
  const watch = new ProgressWatch({ stage: "The acceptance script", idleMs: scriptIdleMs("startup"), now });
  let pending = "";
  return { watch, onOutput: (chunk, stream) => {
    if (stream !== "stderr") return;
    const lines = (pending + chunk.toString("utf8")).split("\n");
    pending = lines.pop()!.slice(-4096);
    for (const line of lines) {
      const event = parsePhaseLine(line);
      if (!event) continue;
      watch.threshold(scriptIdleMs(event.status === "running" ? event.name : "script"));
      watch.stage = `${stageActivity(event.name as AcceptancePhaseName)} (in the acceptance script)`;
      onPhase(event);
    }
  } };
}

type CheckoutPhase = { status: "passed" | "failed"; started_at: number; elapsed_ms: number; expected_ms: number; over_expected: boolean };

/** Put the executor's checkout stage first in the result's phases, with its warning. */
function withCheckoutPhase(outcome: CandidateAcceptanceOutcome, checkout: CheckoutPhase): CandidateAcceptanceOutcome {
  const result = (outcome.result && typeof outcome.result === "object" ? outcome.result : {}) as { phases?: unknown; warnings?: unknown };
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  return { ...outcome, result: { ...result,
    phases: { checkout, ...(result.phases && typeof result.phases === "object" ? result.phases : {}) },
    warnings: checkout.over_expected ? [stageWarning("checkout", checkout.elapsed_ms, checkout.expected_ms), ...warnings] : warnings } };
}

/**
 * The free space one run is admitted with: the retained app (about 0.6 GB),
 * the checkout's rewritten build outputs (about 0.6 GB) and scratch. Each
 * run's result records what it actually took as `disk`, to calibrate this.
 */
export const ACCEPTANCE_DISK_NEED_BYTES = 2 * 1024 ** 3;

/**
 * Production executor. The persistent detached acceptance checkout keeps Rust
 * and dependency builds incremental; it is owned by this daemon and is reset to
 * the exact pin commit before each run. No stage fails for taking long: each
 * is stopped only when it goes silent past its hung threshold, and the run as
 * a whole only at the backstop.
 */
export const runCandidateAcceptance: CandidateAcceptanceExecutor = async (input) => {
  const before = volumeSpace(acceptanceCheckoutPath());
  const outcome = await runMeasuredAcceptance(input);
  const after = volumeSpace(acceptanceCheckoutPath());
  const disk = { need_bytes: ACCEPTANCE_DISK_NEED_BYTES, available_drop_bytes: before.availableBytes - after.availableBytes,
    raw_drop_bytes: before.rawAvailableBytes - after.rawAvailableBytes };
  return { ...outcome, result: { ...(outcome.result && typeof outcome.result === "object" ? outcome.result : {}), disk } };
};

const runMeasuredAcceptance: CandidateAcceptanceExecutor = async (input) => {
  const startedAt = Number(input.env.MANDIBLE_ACCEPTANCE_STARTED_AT ?? Date.now());
  const backstop = acceptanceBackstop(input.signal, { startedAt });
  try {
    const checkout = prepareAcceptanceCheckoutPath();
    return await withOwnedRunLock(checkout, async (_token: string, assertHeld: () => void) => {
      const workspace = new AcceptanceWorkspace(checkout, input);
      let outcome: CandidateAcceptanceOutcome;
      let cleanupError: string | null;
      try {
        outcome = await acceptanceRun(input, workspace, startedAt, backstop);
      } finally {
        assertHeld();
        cleanupError = await workspace.cleanup();
      }
      if (!cleanupError && outcome.status === 'failed' && outcome.result && typeof outcome.result === 'object'
          && 'receipt' in outcome.result && typeof outcome.result.receipt === 'string' && path.isAbsolute(outcome.result.receipt)) {
        const { receipt: _removedCheckpoint, ...result } = outcome.result;
        return { ...outcome, result };
      }
      if (!cleanupError) return outcome;
      return { status: "failed", error: outcome.error ?? describeAcceptanceFailure(new Error(cleanupError), "finalization").text,
        result: { ...(outcome.result as object | null), cleanup_error: cleanupError } };
    }, { recoverStale: true });
  }
  finally { backstop.close(); }
};

async function acceptanceRun(input: CandidateAcceptanceInput, workspace: AcceptanceWorkspace, startedAt: number, backstop: AcceptanceBackstop): Promise<CandidateAcceptanceOutcome> {
  const onPhase = (event: AcceptancePhaseEvent) => {
    backstop.enter(event.name as AcceptancePhaseName);
    input.onPhase?.(event);
  };
  const checkoutStarted = Date.now();
  onPhase({ name: "checkout", status: "running", elapsed_ms: null });
  const prepared = await runAcceptanceCommand(backstop, signal => prepareAcceptanceCheckout(input, workspace, signal))
    .then(value => ({ value }), (error: unknown) => { workspace.observeFailure(error); return { error }; });
  const elapsed = Date.now() - checkoutStarted;
  const checkout: CheckoutPhase = { status: "error" in prepared ? "failed" : "passed", started_at: checkoutStarted, elapsed_ms: elapsed,
    expected_ms: ACCEPTANCE_STAGES.checkout.expectedMs, over_expected: elapsed > ACCEPTANCE_STAGES.checkout.expectedMs };
  onPhase({ name: "checkout", status: checkout.status, elapsed_ms: elapsed });
  if ("error" in prepared) {
    const subprocess = subprocessFailureEvidence(prepared.error);
    return withCheckoutPhase({ status: "failed", result: subprocess ? { subprocess } : null, error: describeAcceptanceFailure(prepared.error, "checkout").text }, checkout);
  }
  const { checkout: checkoutPath } = workspace;
  const { runtime, env } = prepared.value;
  const { watch, onOutput } = acceptanceScriptWatch(onPhase);
  const run = await runAcceptanceCommand(backstop, signal => runSupervisedCommand(runtime, [path.join(checkoutPath, "scripts", "candidate-acceptance.mjs"), "--project", input.projectId, "--work-unit", input.workUnitId],
    { cwd: checkoutPath, env, capture: true, watch, onOutput, graceMs: ACCEPTANCE_CLEANUP_MS, maxBuffer: 16 * 1024 * 1024, signal }))
    .then(result => ({ ...result, failure: null as string | null, diagnostics: null as Record<string, unknown> | null }))
    .catch((error: SupervisedCommandFailure & { cause?: unknown }) => {
      const subprocess = (error.code === "BACKSTOP" ? error.cause : error) as SupervisedCommandFailure;
      workspace.observeFailure(subprocess);
      return { code: subprocess.exitCode ?? null, stdout: subprocess.stdout ?? "", stderr: subprocess.stderr ?? "", failure: error.message, diagnostics: subprocessFailureEvidence(subprocess),
        backstop: error.code === "BACKSTOP" ? error : null };
    });
  watch.close();
  if ("backstop" in run && run.backstop) {
    return withCheckoutPhase({ status: "failed", result: { subprocess: run.diagnostics }, error: describeAcceptanceFailure(run.backstop, backstop.stage).text }, checkout);
  }
  const response = candidateAcceptanceOutcome(input.pinSha, run, { result: null, error: null });
  if (response.status === 'passed') return withCheckoutPhase(response, checkout);
  const checkpoint = input.env.MANDIBLE_ACCEPTANCE_ID && input.env.MANDIBLE_ACCEPTANCE_REQUEST && input.env.MANDIBLE_ACCEPTANCE_TREE
    ? readAcceptanceFailure(path.dirname(checkoutPath), {
      recordId: input.env.MANDIBLE_ACCEPTANCE_ID, requestId: input.env.MANDIBLE_ACCEPTANCE_REQUEST,
      projectId: input.projectId, workUnitId: input.workUnitId,
      pin_sha: input.pinSha, tree_sha: input.env.MANDIBLE_ACCEPTANCE_TREE!,
      base_sha: input.env.MANDIBLE_ACCEPTANCE_BASE!, head_sha: input.env.MANDIBLE_ACCEPTANCE_HEAD!,
      started_at: startedAt,
    }) : { result: null, error: null };
  return withCheckoutPhase(candidateAcceptanceOutcome(input.pinSha, run, checkpoint), checkout);
}
