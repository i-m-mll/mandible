import { randomUUID } from "node:crypto";
import { exactAgentRef, hookAgentIdentity, type AmbientProviderIdentity } from "../../ambient-provider-identity.js";
import type { Db } from "../../db.js";
import { openDaemonIncident, raiseDaemonIncident, resolveDaemonIncident } from "../../operational-incidents.js";
import { observeSessionExecution, SessionExecutionStore } from "../../session-execution.js";
import type { Logger } from "../../types.js";
import { REGISTERED_ROUTE, type NotificationSubjectKind } from "../contract.js";
import type { WakeRouteStore } from "./routes.js";
import type { RegisteredRoute, Result, WakeEnvironment, WakeExecutor, WakeFailureCode, WakeProvider } from "./types.js";

/** The one sentence a wake carries; the message itself is delivered by the woken turn's hooks. */
export const WAKE_TEXT = "Mandible holds a message for this session; it is delivered with this turn.";

/**
 * How long after a wake is sent its session's main thread has to begin a turn
 * for the wake to count as answered; until then it holds further wakes back.
 */
export const WAKE_HOLD_MS = 60_000;

/** `sent`: the provider's entry point took the post. Whether a turn began is `answered_at`. */
export type WakeOutcome = "sent" | WakeFailureCode;

/** One attempt as `session_wakes` records it. */
export interface WakeAttempt {
  id: string;
  provider: WakeProvider;
  session_id: string;
  attempted_at: number;
  finished_at: number | null;
  outcome: WakeOutcome | null;
  error: string | null;
  /** When the session's main thread began a turn after the wake. */
  answered_at: number | null;
}

/** What an attempt amounts to at a given time; the one reading of `session_wakes`. */
export type WakeState =
  | { kind: "in_progress"; since: number }
  | { kind: "failed"; code: WakeFailureCode; detail: string | null }
  /** Sent, and its window for a turn to begin is still open. */
  | { kind: "awaiting"; sent_at: number }
  | { kind: "woken"; answered_at: number }
  /** Sent, and no turn began within its window, whether or not one began later. */
  | { kind: "unanswered"; sent_at: number };

export function wakeState(attempt: WakeAttempt, now: number): WakeState {
  if (attempt.outcome === null) return { kind: "in_progress", since: attempt.attempted_at };
  if (attempt.outcome !== "sent") return { kind: "failed", code: attempt.outcome, detail: attempt.error };
  const sentAt = attempt.finished_at!;
  const deadline = sentAt + WAKE_HOLD_MS;
  if (attempt.answered_at !== null && attempt.answered_at <= deadline) return { kind: "woken", answered_at: attempt.answered_at };
  return now < deadline ? { kind: "awaiting", sent_at: sentAt } : { kind: "unanswered", sent_at: sentAt };
}

/** The daemon incident a provider's wakes raise when the last three in a row started no turn. */
export const unansweredWakeTask = (provider: WakeProvider) => `session-wake-unanswered/${provider}`;
const UNANSWERED_RUN = 3;

export interface WakeReconcilerOptions {
  db: Db;
  routes: WakeRouteStore;
  executors: Readonly<Record<WakeProvider, WakeExecutor>>;
  environment: WakeEnvironment;
  /** The owed row kinds that wake an idle session. */
  kinds: readonly NotificationSubjectKind[];
  logger: Logger;
  now?: () => number;
}

/**
 * Keeps one state true: no session that is outside a turn, can be woken and has
 * no wake outstanding holds an undelivered row of a waking kind. It evaluates
 * one session when a row is stored for it, when its execution state changes,
 * and when it registers a new route.
 */
export class WakeReconciler {
  private readonly inFlight = new Set<Promise<void>>();
  /** Turn starts that arrived while their attempt was still in flight, by attempt id. */
  private readonly answeredInFlight = new Map<string, number>();
  readonly now: () => number;

  constructor(private readonly options: WakeReconcilerOptions) {
    this.now = options.now ?? Date.now;
    // An attempt the previous daemon left running never returned; it holds nothing.
    options.db.prepare(`UPDATE session_wakes SET outcome = 'entry_point_failed', finished_at = ?,
      error = 'the daemon stopped before the attempt returned' WHERE outcome IS NULL`).run(this.now());
  }

  /**
   * Decides synchronously, so two evaluations never both wake, and resolves
   * once the attempt it started (if any) has returned.
   */
  evaluate(provider: WakeProvider, sessionId: string): Promise<void> {
    const attempt = this.decide(provider, sessionId);
    if (!attempt) return Promise.resolve();
    const run = this.attempt(attempt)
      .catch((error) => this.options.logger("error", "session_wake_failed", { provider, error: String(error) }))
      .finally(() => this.inFlight.delete(run));
    this.inFlight.add(run);
    return run;
  }

  /**
   * Follows every execution observation: the main thread's turn start answers
   * the session's latest wake, an `ended` session loses its route, and a change
   * of state is evaluated. Returns the unsubscribe.
   */
  watchExecution(): () => void {
    return observeSessionExecution((provider, sessionId, result) => {
      if (result.status === "applied" && result.observation?.state.kind === "working") this.turnStarted(provider, sessionId);
      if (result.observation?.state.kind === "ended") this.options.routes.drop(provider, sessionId);
      if (result.status === "applied") void this.evaluate(provider, sessionId);
    });
  }

  /**
   * Stores a route the session registered. A changed route is evaluated unless
   * it came with the session's own hook call, which is delivering already.
   */
  register(sessionId: string, route: RegisteredRoute, origin: "hook" | "command"): void {
    if (this.options.routes.register(sessionId, route) && origin === "command") void this.evaluate(route.provider, sessionId);
  }

  /**
   * A route a `mandible` command attached for the session it runs in: the
   * caller's identity names the session, and the route must be its provider's.
   */
  registerFromCommand(identity: AmbientProviderIdentity | null, raw: unknown): Result<void, string> {
    const route = REGISTERED_ROUTE.safeParse(raw);
    if (!route.success) return { ok: false, error: "malformed" };
    if (!identity || identity.provider !== route.data.provider) return { ok: false, error: "not_the_caller_provider" };
    const sessionId = route.data.provider === "claude" ? identity.session_id : identity.agent_id;
    if (!sessionId) return { ok: false, error: "no_session" };
    this.register(sessionId, route.data, "command");
    return { ok: true, value: undefined };
  }

  /**
   * The session's main thread began a turn, which answers its latest wake. For
   * Claude and Codex this is a `working` execution observation; Antigravity,
   * whose execution Mandible does not record, reports it with its turn-start
   * notices collect.
   */
  turnStarted(provider: WakeProvider, sessionId: string): void {
    const { db } = this.options;
    const attempt = latestWakeAttempt(db, provider, sessionId, 0);
    if (!attempt) return;
    const now = this.now();
    if (attempt.outcome === null) { this.answeredInFlight.set(attempt.id, now); return; }
    if (attempt.outcome !== "sent" || attempt.answered_at !== null) return;
    db.prepare("UPDATE session_wakes SET answered_at = ? WHERE id = ?").run(now, attempt.id);
    this.resolveIfWoken({ ...attempt, answered_at: now }, now);
  }

  /** Resolves when every attempt started so far has returned. */
  async settled(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
  }

  private decide(provider: WakeProvider, sessionId: string): WakeAttempt | null {
    const { db, kinds } = this.options;
    if (kinds.length === 0) return null;
    const main = exactAgentRef(hookAgentIdentity(provider, sessionId, undefined));
    const owed = db.prepare(`SELECT 1 FROM notifications WHERE delivered_at IS NULL AND recipient_kind = 'session'
      AND subject_kind IN (SELECT value FROM json_each(?1)) AND (
        (subject_kind = 'message' AND responsible_agent_ref = ?2)
        OR (subject_kind <> 'message' AND recipient_provider = ?3 AND recipient_id = ?4)) LIMIT 1`)
      .get(JSON.stringify(kinds), main, provider, sessionId);
    if (!owed) return null;
    if (provider !== "antigravity") {
      const state = new SessionExecutionStore(db).read(provider, sessionId)?.state.kind;
      if (state === undefined || state === "working" || state === "ended") return null;
    }
    const now = this.now();
    const latest = latestWakeAttempt(db, provider, sessionId, 0);
    const held = latest ? wakeState(latest, now).kind : null;
    if (held === "in_progress" || held === "awaiting") return null;
    const attempt: WakeAttempt = { id: randomUUID(), provider, session_id: sessionId, attempted_at: now,
      finished_at: null, outcome: null, error: null, answered_at: null };
    db.prepare("INSERT INTO session_wakes (id, provider, session_id, attempted_at) VALUES (?, ?, ?, ?)")
      .run(attempt.id, provider, sessionId, now);
    this.raiseIfUnanswered(provider, now);
    return attempt;
  }

  /** Raises the provider's incident when its last three sent wakes whose window has passed all started no turn. */
  private raiseIfUnanswered(provider: WakeProvider, now: number): void {
    const recent = this.options.db.prepare(`SELECT * FROM session_wakes WHERE provider = ? AND outcome = 'sent' AND finished_at <= ?
      ORDER BY finished_at DESC, rowid DESC LIMIT ?`).all(provider, now - WAKE_HOLD_MS, UNANSWERED_RUN) as WakeAttempt[];
    if (recent.length < UNANSWERED_RUN || recent.some((attempt) => wakeState(attempt, now).kind !== "unanswered")) return;
    const raised = raiseDaemonIncident(this.options.db, { task: unansweredWakeTask(provider), exitClass: "timeout", observedAt: now });
    if (raised.raised) this.options.logger("error", "session_wakes_unanswered", { provider, incident_id: raised.incident_id });
  }

  private resolveIfWoken(attempt: WakeAttempt, now: number): void {
    if (wakeState(attempt, now).kind !== "woken") return;
    const task = unansweredWakeTask(attempt.provider);
    const incidentId = openDaemonIncident(this.options.db, task);
    if (incidentId) resolveDaemonIncident(this.options.db, { incidentId, task, observedAt: now });
  }

  private async attempt(attempt: WakeAttempt): Promise<void> {
    const { db, routes, executors, environment, logger } = this.options;
    const registered = routes.get(attempt.provider, attempt.session_id);
    let outcome: WakeOutcome, error: string | null = null;
    try {
      const result = await executors[attempt.provider](
        { provider: attempt.provider, session_id: attempt.session_id, registered, text: WAKE_TEXT }, environment);
      if (result.ok) outcome = "sent";
      else {
        outcome = result.error.code;
        if ("detail" in result.error) error = result.error.detail;
      }
    } catch (thrown) {
      outcome = "entry_point_failed";
      error = `the executor threw: ${String(thrown)}`;
      logger("error", "wake_executor_threw", { provider: attempt.provider, error: String(thrown) });
    }
    if (registered) error = error?.replaceAll(registered.token, "<token>") ?? null;
    if (outcome === "route_refused") routes.drop(attempt.provider, attempt.session_id);
    const finishedAt = this.now();
    const answeredAt = outcome === "sent" ? this.answeredInFlight.get(attempt.id) ?? null : null;
    this.answeredInFlight.delete(attempt.id);
    db.prepare("UPDATE session_wakes SET outcome = ?, finished_at = ?, error = ?, answered_at = ? WHERE id = ?")
      .run(outcome, finishedAt, error, answeredAt, attempt.id);
    if (answeredAt !== null) this.resolveIfWoken({ ...attempt, outcome, finished_at: finishedAt, error, answered_at: answeredAt }, finishedAt);
    logger("info", "session_wake", { provider: attempt.provider, session_id: attempt.session_id, outcome });
  }
}

/** The session's latest attempt made at or after `since`. */
export function latestWakeAttempt(db: Db, provider: WakeProvider, sessionId: string, since: number): WakeAttempt | null {
  return (db.prepare(`SELECT * FROM session_wakes WHERE provider = ? AND session_id = ? AND attempted_at >= ?
    ORDER BY attempted_at DESC, rowid DESC LIMIT 1`).get(provider, sessionId, since) as WakeAttempt | undefined) ?? null;
}
