import { AGENDA_PRESENCE_PATH, DOMAIN_EVENTS } from "./contracts.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type http from "node:http";
import { WebSocketServer } from "ws";
import { getDbPath, openDb, setDb, type Db } from "./db.js";
import { startLedgerWarmTimer, warmLedger } from "./ledger-warm.js";
import {
  configureDaemonLogger,
  flushDaemonLogger,
  getDaemonLogger,
  startDaemonLogRetention,
  stopDaemonLogger,
} from "./daemon-log.js";
import {
  openOperationalLogStore,
  type OperationalLogStore,
} from "./operational-log-db.js";
import { observeOperationalLogStoreOpen } from "./operational-log-incident.js";
import { allowsOperationalMutations, resolveInstanceInfo } from "./instance-policy.js";
import { RequestQueue } from "./request-queue.js";
import { runCandidateAcceptance } from "./candidate-acceptance.js";
import { volumeSpace } from "./free-space.js";
import { NavMetadataEnricher } from "./nav-enrichment.js";
import { SessionRegistry } from "./registry.js";
import { ReaperTimer } from "./session-reaper.js";
import { broadcast, SseManager, setSseManager } from "./sse.js";
import { Router, createServer, createLocalSocketServer, startServer, attachWebSocketUpgrade } from "./server.js";
import { localApiSocketPath, startLocalApiSocket } from "./local-api-socket.js";
import { recordInteraction } from "./preview-interaction.js";
import { FileRpcTransport } from "./file-rpc-transport.js";
import { SessionExecutionOutbox } from "./session-execution.js";
import { executionOutboxDir } from "./session-execution-outbox.js";
import {
  isDaemonReady,
  isDaemonWarm,
  removePidFile,
  setDaemonReady,
  setDaemonWarm,
  writePidFile,
} from "./lifecycle.js";
import { registerSessionRoutes } from "./routes/sessions.js";
import { registerAgendaRoutes } from "./routes/agenda.js";
import { AgendaTurns } from "./agenda/turn-check.js";
import { AgendaPresence, yourMoveItems } from "./agenda/presence.js";
import { acceptAgendaPresencePage } from "./agenda/presence-socket.js";
import { resolveAgendaSession } from "./agenda/transfer.js";
import { AGENDA_NOTICE_KINDS } from "./agenda/delivery.js";
import { registerRequestRoutes } from "./routes/request.js";
import { registerNoticeRoutes } from "./routes/notices.js";
import { DEFAULT_WAKE_ENVIRONMENT } from "./notices/wake/environment.js";
import { WAKE_EXECUTORS } from "./notices/wake/executors.js";
import { WakeReconciler } from "./notices/wake/reconciler.js";
import { WakeRouteStore } from "./notices/wake/routes.js";
import { createOutcomeReporter } from "./notices/report.js";
import { registerRepoRoutes } from "./routes/repos.js";
import { registerIssueRoutes } from "./routes/issues.js";
import { registerInterfaceNoteRoutes } from "./routes/interface-notes.js";
import { currentMandibleBuild } from "./interface-notes/receiving-project.js";
import { interfaceNotesHome, relaySourceNoteEvents } from "./interface-notes/source.js";
import { registerLedgerChangeRoutes } from "./routes/ledger-changes.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { raiseOpenUserNotifications } from "./notices/user-notifications.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerUserSettingsRoutes } from "./routes/user-settings.js";
import { registerHostUserPreferencesRoutes } from "./routes/host-user-preferences.js";
import { HostUserPreferencesStore, normalizeAppTheme } from "./host-user-preferences.js";
import { registerSystemRoutes } from "./routes/system.js";
import { registerConversationRoutes } from "./routes/conversations.js";
import { registerConversationControlRoutes } from "./routes/conversation-control.js";
import { registerConversationSpawnRoutes } from "./routes/conversation-spawn.js";
import { ConversationControlService } from "./conversation-control/service.js";
import { registerDefaultConversationControllers } from "./conversation-control/default-adapters.js";
import { registerConversationCustodyRoutes } from "./routes/conversation-custody.js";
import { RepoScanner } from "./repo-scanner.js";
import { registerConsoleRoutes } from "./routes/console.js";
import { registerGraphRoutes } from "./routes/graph.js";
import { registerHookRoutes } from "./routes/hooks.js";
import { registerProviderRoutes } from "./routes/providers.js";
import { registerWorkUnitRoutes } from "./routes/work-units.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import { SessionManager } from "./session-manager.js";
import { registerBackupRoutes } from "./routes/backup.js";
import { MetadataBackupService } from "./metadata-backup-service.js";
import { registerRequestHookRoutes } from "./routes/request-hooks.js";
import { registerTimelineRoutes } from "./routes/timeline.js";
import { workerLedgerReaderPool } from "./ledger-reads/index.js";
import { registerSpacesRoutes } from "./routes/spaces.js";
// Umbrella 99b74d6 / issue ce22a3a — briefing review store, ingest, and sweep.
import { registerBriefingRoutes } from "./routes/briefing.js";
// Umbrella 99b74d6 / issue ce83a84 — human-initiated agent dispatch.
import { registerAgentDispatchRoutes } from "./routes/agent-dispatch.js";
// Issue 0bc2279 — executor task inventory receipts and read-only projection.
import { registerTaskRoutes } from "./routes/tasks.js";
import { registerOperationalIncidentRoutes } from "./routes/operational-incidents.js";
import { registerManagedReminderRoutes } from "./routes/reminders.js";
import { registerTagRoutes } from "./routes/tags.js";
import {
  startManagedReminderScheduler,
  stopManagedReminderScheduler,
} from "./managed-reminder-scheduler.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerUserRoutes } from "./routes/users.js";
import { registerClientAuthRoutes } from "./routes/client-auth.js";
import { ClientAuthenticator } from "./client-auth/index.js";
import { validatePreviewWritableRoots } from "./security/effect-policy.js";
import {
  authorizeManagedSessionWebSocket,
} from "./client-auth/authz.js";
import { registerDesktopHandoffRoute } from "./routes/desktop-handoff.js";
import { registerTrashRoutes } from "./routes/trash.js";
import { startTrashGcScheduler, stopTrashGcScheduler } from "./trash-service.js";
import { stopRepoMaintenance } from "./repo-maintenance.js";
import { registerWorkflowRoutes } from "./routes/workflows.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import { attachDashboardBadgePublisher, readDashboardBadgeCounts } from "./dashboard-badges.js";
import { startIngestion, startBackgroundIngestion, stopIngestionGracefully, triggerTargetedIngest } from "./ingestion.js";
import { ensureExactConversationFresh } from "./conversations/freshness.js";
import { cacheRootedLedgerDir, settleConversationStructureCacheFiles } from "./conversations/structure-cache-path.js";
import { WorkUnitReconciler } from "./work-unit-reconciler.js";
import { ChildRetentionScheduler } from "./conversations/retention.js";
import { defaultCodexNativeArchiveAdapter } from "./conversation-control/codex-native-archive.js";
import { installedResourceRoot, readInstalledRelease } from "../scripts/installed-release.mjs";
import SqliteDatabase from "./sqlite.js";
import { checkSchemaCompatibility } from "./db-migrations.js";
import { materializeCoworkCliCache } from "./cowork-cli-cache.js";
import { startProtectedBranchGuardProjection } from "./protected-branch-guard.js";
import { onProtectionInputsChanged } from "./protection-inputs.js";
import { getMandibleHomePath } from "./platform-paths.js";
import { getOperator } from "./users/store.js";
import { getSetting } from "./client-auth/settings-kv.js";
import type { Logger, StartupCommitInfo } from "./types.js";
import { DaemonMemoryDiagnostics, memoryWarningFractionFromEnv } from "./daemon-memory.js";
import { EventLoopLagDiagnostics } from "./daemon-event-loop.js";
import { EventLoopStallIncident } from "./event-loop-stall-incident.js";
import { enrollPreviewApprovalKey, instanceOperatorSigning } from "./operator-signing/instance-signing.js";
import { registerApprovalHelperBundle, resolveApprovalHelperPath } from "./operator-signing/signer.js";
import {
  RestartAvailabilityStore,
  restartAvailabilityInstanceKey,
} from "./restart-availability.js";
import { DEFAULT_BACKEND_PORT } from "./canonical-origin.js";
import { attribute } from "./main-thread-work.js";

let startupInfo: StartupCommitInfo | null = null;

export interface DaemonHandle {
  port: number;
  server: http.Server;
  db: Db;
  sse: SseManager;
  close: () => Promise<void>;
}

export interface StartOptions {
  port?: number;
  dbPath?: string;
  pidFilePath?: string;
  handleSignals?: boolean;
  operationalLogDbPath?: string;
  /** Isolated client-auth state root for embedded runtimes and tests. */
  clientAuthDir?: string;
}

export function startBackgroundIngestionAfterStartupRepoScan(
  scan: Promise<unknown>,
  start: () => void,
  logger: Logger,
): () => void {
  let cancelled = false;
  const startAfterScan = () => {
    if (cancelled) return;
    try {
      start();
    } catch (error) {
      logger("warn", "ingestion_start_failed", { error: String(error) });
    }
  };
  void scan.then(
    startAfterScan,
    (error) => {
      logger("warn", "startup_work_scan_failed", { error: String(error) });
      startAfterScan();
    },
  );
  return () => { cancelled = true; };
}

export async function startDaemon(options: StartOptions = {}): Promise<DaemonHandle> {
  const startupEpoch = randomUUID();
  const traceBoot = daemonBootTrace(startupEpoch);
  traceBoot("daemon_entry");
  // Bug: 645f8a8 — arm the readiness gate before any startup work. Health
  // reports ready:false from the moment the listener accepts connections until
  // critical init completes below, so a page loaded mid-startup keeps the
  // splash up and request/dashboard mutations are blocked.
  setDaemonReady(false);
  setDaemonWarm(false);
  startupInfo = null;
  const port = options.port ?? getPort();
  let logger = getDaemonLogger();
  const memoryDiagnostics = new DaemonMemoryDiagnostics({
    logger: (level, message, details) => logger(level, message, details),
    warningFraction: memoryWarningFractionFromEnv(),
  });
  memoryDiagnostics.sample();
  const dbPath = options.dbPath ?? getDbPath();
  const instance = resolveInstanceInfo({
    dbPath,
    dbPathSource: options.dbPath
      ? "start_options"
      : process.env.MANDIBLE_INSTANCE_DB_PATH_SOURCE
        ?? (process.env.MANDIBLE_DB ? "env" : "default"),
  });
  validatePreviewWritableRoots(instance);
  const operationalMutationsAllowed = allowsOperationalMutations(instance);
  const restartAvailability = operationalMutationsAllowed
    ? new RestartAvailabilityStore({ instanceKey: restartAvailabilityInstanceKey(port) })
    : null;
  // A ledger write waits for the ingestion worker's connection to release the
  // write lock rather than failing: clients do not retry writes, and the
  // longest measured ingestion transaction (a 1.4 GB transcript) holds the lock
  // for about 0.9 s, within openDb's busy budget. Issue: 29e81ab.
  // Settled once, before any connection or worker opens the structure cache.
  const structureCacheDir = cacheRootedLedgerDir(path.resolve(dbPath), process.env.MANDIBLE_CONVERSATION_STRUCTURE_DB);
  if (structureCacheDir) settleConversationStructureCacheFiles(path.resolve(dbPath), structureCacheDir);
  const db = openDb(dbPath);
  traceBoot("ledger_opened");
  const ledgerWarm = instance.role === "main"
    ? warmLedger(db.name, (level, event, details) => logger(level, event, details))
    : null;
  const ledgerReader = workerLedgerReaderPool(db.name, { size: 4, conversationSize: 4 });
  let operationalLogStore: OperationalLogStore | null = null;
  let operationalLogOpenError: unknown = null;
  if (operationalMutationsAllowed) {
    try {
      operationalLogStore = openOperationalLogStore(dbPath, {
        dbPath: options.operationalLogDbPath,
      });
    } catch (error) {
      process.stderr.write(`${JSON.stringify({
        level: "error",
        event: "operational_log_db_open_failed",
        time: new Date().toISOString(),
        error: String(error),
      })}\n`);
      operationalLogOpenError = error;
    }
  }
  logger = configureDaemonLogger(operationalLogStore?.db ?? db, {
    persist: Boolean(operationalLogStore),
    settingsDb: db,
  });
  if (operationalMutationsAllowed) {
    try {
      observeOperationalLogStoreOpen(db, operationalLogOpenError);
    } catch (error) {
      logger("error", "operational_log_open_incident_failed", { error: String(error) });
    }
  }
  traceBoot("logger_configured");
  const eventLoopDiagnostics = new EventLoopLagDiagnostics(
    (level, message, details) => logger(level, message, details),
  );
  // Seed the snapshot so health and ingestion-backoff reads (which no longer
  // sample directly) have a value before the first periodic tick.
  eventLoopDiagnostics.sample();
  const sse = new SseManager();
  const version = resolveVersion();
  let readyRestartGeneration: string | null = null;
  let closing = false;
  let startupRepoScanComplete = false;
  const updateWarmReadiness = () => {
    if (closing || !startupRepoScanComplete) return;
    setDaemonWarm(true);
    if (readyRestartGeneration) {
      restartAvailability?.markWarm(readyRestartGeneration);
    }
    logger("info", "daemon_warm", { port });
  };

  // Set singletons so partition code can use broadcast() and getDb()
  setDb(db);
  setSseManager(sse);
  sse.startHeartbeat();

  // Issue 708dc4c — client-authentication gate. Wired into the router boundary
  // so token-bearing requests resolve to a user identity (compat mode by
  // default: unauthenticated loopback still works and unattributed writes are
  // counted; strict mode rejects anonymous mutations).
  const clientAuth = new ClientAuthenticator(db, {
    instance,
    startupEpoch,
    secretsDir: options.clientAuthDir,
    sessionAuthorityDir: process.env.MANDIBLE_LOCAL_SESSION_AUTHORITY_DIR?.trim() || undefined,
  });
  const wakeReconciler = new WakeReconciler({
    db, routes: new WakeRouteStore(), executors: WAKE_EXECUTORS, environment: DEFAULT_WAKE_ENVIRONMENT, kinds: ["message", AGENDA_NOTICE_KINDS.submission, AGENDA_NOTICE_KINDS.hand], logger,
  });
  const stopWakeWatch = wakeReconciler.watchExecution();
  // Create router and register all partition routes
  const router = new Router({
    logger, instance, clientAuth, registerWakeRoute: (identity, route) => wakeReconciler.registerFromCommand(identity, route),
  });
  const sessionRegistry = new SessionRegistry(db, logger);
  const approvalHelper = instance.role === "preview" ? null : resolveApprovalHelperPath();
  if (approvalHelper && process.platform === "darwin") {
    void registerApprovalHelperBundle(approvalHelper).then((registered) => {
      if (!registered.ok) logger("warn", "approval_helper_registration_failed", { detail: registered.detail });
    });
  }
  const operatorSigning = instanceOperatorSigning(db, instance);
  if (instance.role === "preview") {
    void enrollPreviewApprovalKey(operatorSigning).then((enrolled) => {
      if (!enrolled.ok) logger("warn", "preview_approval_key_enrollment_failed", { detail: enrolled.detail });
    }, (error: unknown) => {
      logger("warn", "preview_approval_key_enrollment_failed", { error: String(error) });
    });
  }
  const requestQueue = new RequestQueue({
    operatorSigning,
    backgroundMaintenance: operationalMutationsAllowed,
    allowExternalEffects: operationalMutationsAllowed,
    restartAvailability: restartAvailability ?? undefined,
    startupEpoch,
    // Issue 7d83fe5 — the main daemon owns candidate acceptance of runtime
    // self-update requests and runs it automatically.
    candidateAcceptanceExecutor: instance.role === "main" && operationalMutationsAllowed ? runCandidateAcceptance : null,
    freeSpace: volumeSpace,
    outcomeReporter: createOutcomeReporter(db),
  });
  registerRequestRoutes(router, requestQueue, ledgerReader);
  const agendaPresence = new AgendaPresence((session) => yourMoveItems(db, session));
  const agendaState = { turns: new AgendaTurns(), presence: agendaPresence, publicOrigin: instance.public_origin };
  sse.observe((type) => { if (type === DOMAIN_EVENTS.AGENDA_CHANGED) agendaPresence.agendaChanged(); });
  registerNoticeRoutes(router, requestQueue.notices!, db, { reconciler: wakeReconciler }, agendaState);
  const repoScanner = registerRepoRoutes(router, new RepoScanner({
    config_path: instance.role === "preview"
      ? path.join(instance.preview_root!, "work", "repos.json")
      : undefined,
    config_root: instance.role === "preview" ? instance.preview_root! : undefined,
    on_event: (event) => {
      broadcast(event);
      if (event.type === "repos:scan:completed") {
        startupRepoScanComplete = true;
        updateWarmReadiness();
      }
    },
  }));
  // Issue c8817ff — a newly registered checkout becomes a tracked work repository at once.
  onProtectionInputsChanged((reason) => {
    if (reason !== "checkout:add" && reason !== "checkout:relocate") return;
    repoScanner.refreshRepoInfos().catch((error) => getDaemonLogger()("error", "work_repo_refresh_failed", { subsystem: "repo-scanner", reason, error: String(error) }));
  });
  registerTrashRoutes(router, db);
  const hostUserPreferences = new HostUserPreferencesStore(instance.user_preferences_root);
  // The mode the client would resolve: the operator's host preference, else the ledger setting.
  const readAppThemeMode = async () => {
    const operator = getOperator(db);
    const preference = operator ? (await hostUserPreferences.readAppTheme(operator.id)).value : null;
    return preference ?? normalizeAppTheme(getSetting(db, "app_theme")) ?? "system";
  };
  // Bug: f3dbb3e — pass sessionRegistry immediately; sessionManager is set after creation via issueDeps ref
  const issueDeps: { sessionRegistry?: import("./registry.js").SessionRegistry; sessionManager?: import("./session-manager.js").SessionManager; conversationControl?: ConversationControlService } = { sessionRegistry };
  registerIssueRoutes(router, repoScanner, issueDeps, ledgerReader);
  const notesHome = interfaceNotesHome(instance);
  registerInterfaceNoteRoutes(router, db, notesHome, currentMandibleBuild(MANDIBLE_ROOT));
  registerLedgerChangeRoutes(router, db);
  registerSettingsRoutes(router, instance.role);
  registerUserSettingsRoutes(router, db);
  registerHostUserPreferencesRoutes(router, hostUserPreferences);
  registerSystemRoutes(router, repoScanner, operationalLogStore?.db ?? db);
  const backupService = registerBackupRoutes(router, new MetadataBackupService(db, logger));

  const reaperTimer = new ReaperTimer(sessionRegistry, logger);
  registerSessionRoutes(router, sessionRegistry);
  registerAgendaRoutes(router, db, ledgerReader, agendaState,
    (session) => wakeReconciler.evaluate(session.provider, session.provider_session_id), operatorSigning);

  registerGraphRoutes(router, ledgerReader);
  registerProviderRoutes(router, ledgerReader);
  // Bug: 8a281b3 — work-unit routes need sessionRegistry + sessionManager for liveness overlay
  // sessionManager is declared below; registerWorkUnitRoutes is called after it's created.

  const sessionManager = new SessionManager(
    db,
    logger,
    sessionRegistry,
    clientAuth,
  );
  const conversationControl = new ConversationControlService(db, {
    onChange: (snapshot) => broadcast({
      type: DOMAIN_EVENTS.CONVERSATION_CONTROL_UPDATED,
      event: DOMAIN_EVENTS.CONVERSATION_CONTROL_UPDATED,
      data: snapshot,
    }),
    onProviderEvent: (event) => broadcast({
      type: DOMAIN_EVENTS.CONVERSATION_PROVIDER_EVENT,
      event: DOMAIN_EVENTS.CONVERSATION_PROVIDER_EVENT,
      data: event,
    }),
    onTerminalTurn: async ({ conversation_id, provider_session_id }) => {
      const result = await triggerTargetedIngest({ sessionRef: provider_session_id });
      try {
        await ensureExactConversationFresh(db, conversation_id);
        return { status: `${result.status}:fresh` };
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? String((error as { code: unknown }).code)
          : "freshness_error";
        return { status: `${result.status}:${code}` };
      }
    },
    logger,
  });
  registerDefaultConversationControllers(conversationControl, requestQueue.notices!);
  // Bug: f3dbb3e — late-bind sessionManager into issue route deps for canonical liveness
  issueDeps.sessionManager = sessionManager;
  issueDeps.conversationControl = conversationControl;
  registerWorkUnitRoutes(router, sessionManager, logger, { requestQueue });
  raiseOpenUserNotifications(db);
  registerNotificationRoutes(router, db);
  registerDashboardRoutes(router, db);
  const detachDashboardBadgePublisher = attachDashboardBadgePublisher(sse, () => readDashboardBadgeCounts(db), logger);
  registerConsoleRoutes(router, sessionManager);
  registerConversationSpawnRoutes(router, db, conversationControl);
  registerHookRoutes(router);
  // Bug: 4afab83 — request hooks CRUD routes
  registerRequestHookRoutes(router);
  // Bug: 9f66ad9 — webhook ingestion endpoint with session routing
  registerWebhookRoutes(router, sessionManager);
  registerTimelineRoutes(router, ledgerReader);
  registerSpacesRoutes(router);
  // Issue: ce22a3a — briefing ingestion, review queue, and decision routes
  registerBriefingRoutes(router, db, ledgerReader, operatorSigning);
  // Issue: ce83a84 — human-only agent dispatch (preview, dispatch, events)
  registerAgentDispatchRoutes(router, db);
  // Issue: 0bc2279 — executor task inventory (registered-publisher POST, read projection)
  registerTaskRoutes(router, db);
  // Issue 5308097 — durable executor-reported operational incident ledger.
  registerOperationalIncidentRoutes(router, db);
  // Issue e257e5c — bounded, attributable, first-party reminder mutations.
  registerManagedReminderRoutes(router, db);
  registerTagRoutes(router, db);
  // Issue: 3d85f43 — canonical project registry CLI/API
  registerProjectRoutes(router, operatorSigning);
  // Issue: e89c2b0 — user registry core (users, credentials, bindings, evidence)
  registerUserRoutes(router, operatorSigning);
  // Issue: 708dc4c — client-auth token mint/list, mode toggle, and telemetry.
  registerClientAuthRoutes(router, clientAuth);
  registerWorkflowRoutes(router);
  registerDesktopHandoffRoute(router);
  registerConversationRoutes(router, ledgerReader, sessionRegistry);
  registerConversationControlRoutes(router, conversationControl, { db, instance });
  registerConversationCustodyRoutes(router, db);

  try {
    materializeCoworkCliCache({
      sourceRoot: MANDIBLE_ROOT,
      version,
      logger,
    });
  } catch (error) {
    logger("warn", "cowork_cli_cache_materialize_failed", { error: String(error) });
  }

  const navEnricher = new NavMetadataEnricher(sessionRegistry, logger);
  if (operationalMutationsAllowed) {
    navEnricher.start();
  }

  const previewRoot = instance.role === "preview" ? instance.preview_root : null;
  const interaction = previewRoot ? { recordInteraction: () => recordInteraction(previewRoot) } : {};
  const fileRpcTransport = new FileRpcTransport({ router, logger, instance, ...interaction });
  const socketPath = localApiSocketPath(instance);
  const executionOutbox = new SessionExecutionOutbox(executionOutboxDir(socketPath), db, logger);
  const serverOptions: Parameters<typeof createServer>[0] = {
    db, sse, logger, version, router,
    startupEpoch,
    getStartupInfo: () => startupInfo,
    isRebuilding: () => requestQueue.isShuttingDown,
    getRebuildFailure: () => requestQueue.rebuildFailure,
    // Bug: 645f8a8 — report lifecycle-owned readiness in health.
    isReady: () => isDaemonReady(),
    isWarm: () => isDaemonWarm(),
    // Health retains periodic samples and reads the same active collectors without resetting them.
    // A per-request eventLoopDiagnostics.sample() reset the underlying interval
    // histogram on every /api/health poll, discarding the window the 30 s timer
    // relies on for lag detection. Issue: 0d81726.
    getCurrentDiagnostics: async () => {
      const current = await eventLoopDiagnostics.currentAfterTurn();
      const observedAt = current.eventLoop.intervalEndedAt;
      return { ...current, observedAt, memory: memoryDiagnostics.current(observedAt) };
    },
    getMemoryDiagnostics: () => memoryDiagnostics.snapshot(),
    getEventLoopDiagnostics: () => eventLoopDiagnostics.snapshot(),
    readEventLoopTurnMs: () => eventLoopDiagnostics.readTurnMs(),
    instance,
    fileRpcDir: fileRpcTransport.dir,
    localSocketPath: socketPath,
    clientAuth,
    readAppThemeMode,
    ...interaction,
  };
  const server = createServer(serverOptions);

  // Attach WebSocket upgrade handler for console backend sessions (Bug: e980dd8)
  const wss = new WebSocketServer({ noServer: true });
  attachWebSocketUpgrade(server, (req, socket, head) => {
    void (async () => {
      // A WebSocket is a cross-origin write-capable channel. Browsers send an
      // Origin header here, but no CSRF header, so bind it to this instance's
      // exact registered origin before resolving the OS-owned human.
      if (req.headers.origin !== instance.public_origin
          || req.headers.host !== new URL(instance.public_origin).host
          || req.headers["sec-fetch-site"] === "cross-site") {
        socket.destroy();
        return;
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === AGENDA_PRESENCE_PATH) {
        wss.handleUpgrade(req, socket, head, (ws) =>
          acceptAgendaPresencePage(ws, agendaPresence, (ref) => resolveAgendaSession(db, ref)));
        return;
      }
      const match = url.pathname.match(/^\/terminal\/([^/]+)$/);
      if (!match) {
        socket.destroy();
        return;
      }
      const sessionId = decodeURIComponent(match[1]);
      const session = sessionManager.get(sessionId);
      if (!session) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
        return;
      }
      const contextHeader = req.headers["x-mandible-session-context"];
      const compact = Array.isArray(contextHeader) ? contextHeader[0] : contextHeader;
      const identity = compact
        ? await clientAuth.authenticateInternalContext(compact)
        : clientAuth.localBrowserIdentity();
      if (!identity || !authorizeManagedSessionWebSocket(
        db,
        identity,
        session.meta.owner_user_id,
        sessionManager.isCredentialBearing(sessionId),
      )) {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          socket.destroy();
          return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const added = sessionManager.addWsClient(sessionId, ws);
        if (!added) {
          ws.close(1008, "session not found");
          return;
        }

      });
    })().catch(() => socket.destroy());
  }, instance);

  const actualPort = await startServer(server, port, { logger });
  traceBoot("http_listening");
  const localServer = createLocalSocketServer(serverOptions);
  let closeLocalSocket: () => Promise<void>;
  try {
    closeLocalSocket = await startLocalApiSocket(localServer, socketPath);
  } catch (error) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
  try {
    fileRpcTransport.start();
    executionOutbox.start();
  } catch (error) {
    fileRpcTransport.stop();
    executionOutbox.stop();
    await closeLocalSocket();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
  // A failed bind must not replace the healthy daemon's gateway target.
  // Register the port the listener actually owns, including when port 0 was requested.
  if (instance.role === "main") {
    clientAuth.registerInstance({
      instance_id: instance.instance_id,
      installation_id: instance.installation_id,
      role: "main",
      public_origin: instance.public_origin,
      backend_origin: `http://127.0.0.1:${actualPort}`,
      backend_generation: instance.backend_generation,
      effect_ceiling: instance.allowed_effects,
      writable_roots: instance.writable_roots,
    });
  }
  writePidFile(process.pid, options.pidFilePath);
  logger("info", "server_started", { port: actualPort });
  traceBoot("transports_ready");
  const stopNoteRelay = notesHome.kind === "source"
    ? relaySourceNoteEvents(notesHome.socketPath, (payload) => broadcast(DOMAIN_EVENTS.INTERFACE_NOTE_CHANGED, payload), (event, detail) => logger("warn", event, detail))
    : () => undefined;

  // Initialize console session manager: reconcile DB state, restart operator if configured.
  try {
    sessionManager.init({ readOnly: !operationalMutationsAllowed });
  } catch (error) {
    logger("warn", "session_manager_init_failed", { error: String(error) });
  }
  if (operationalMutationsAllowed) {
    const errors = await conversationControl.reconcileAfterRestart();
    if (errors.length > 0) logger("warn", "conversation_control_reconciliation_errors", { errors });
    sessionRegistry.onLifecycle((session) => conversationControl.syncRegisteredOwnership(session));
    await sessionRegistry.reapDead();
    conversationControl.syncRegisteredOwnership();
  }

  // Self-health-check: periodically verify the server is still accepting
  // connections. This catches the zombie state where the listen socket died
  // silently (e.g., due to an OS-level error that didn't emit an 'error'
  // event) while SSE streams keep the process alive.
  const eventLoopStallIncident = operationalMutationsAllowed ? new EventLoopStallIncident(db, logger) : null;
  const healthCheckTimer = setInterval(attribute("timer:health_window", () => {
    const intervalEndedAt = Date.now();
    memoryDiagnostics.sample(intervalEndedAt);
    const eventLoopWindow = eventLoopDiagnostics.sample(intervalEndedAt);
    eventLoopStallIncident?.observe(eventLoopWindow);
    if (!server.listening) {
      logger("error", "self_health_check_failed", {
        message: "server.listening is false, exiting for supervisor restart"
      });
      process.exit(1);
    }
  }), 30_000);
  if (typeof healthCheckTimer === "object" && "unref" in healthCheckTimer) {
    healthCheckTimer.unref();
  }
  // Bug: 645f8a8 — critical startup work is complete: the server is listening,
  // routes are registered, the DB is open, the pid file is written, the session
  // manager has initialized. Normal dashboard
  // mutations (request approve/reject, etc.) are now safe. Flip the readiness gate
  // so health reports ready:true and the UI can drop the splash / re-enable
  // mutation controls. Deferred background scans (issue scan, session
  // discovery) run after this point and intentionally do NOT gate readiness.
  traceBoot("critical_reconciliation_complete");
  await ledgerWarm;
  traceBoot("ledger_warm_complete");
  const ledgerWarmTimer = instance.role === "main" ? startLedgerWarmTimer(db.name, logger) : null;
  startIngestion(logger, {
    dbPath,
    background:false,
    getBackgroundBackoffMs:()=>eventLoopDiagnostics.snapshot().backgroundBackoffMs,
  });
  setDaemonReady(true);
  traceBoot("ready");
  readyRestartGeneration = restartAvailability?.markReady() ?? null;
  logger("info", "daemon_ready", { port: actualPort });

  // Visible-first boot no longer requests /api/repos on every route, so
  // start the yielding scanner explicitly. Its completion event advances the
  // warm tier after the first reconciliation pass, even when a recent scan is
  // reused from the persisted skip window.
  const startupRepoScan = operationalMutationsAllowed
    ? repoScanner.scanAllAsync({ skip_recent: true })
    : null;
  const startInstanceIngestion = () => {
    try {
      startBackgroundIngestion();
    } catch (error) {
      logger("warn", "ingestion_start_failed", { error: String(error) });
    }
  };
  const cancelStartupIngestion = startupRepoScan
    ? startBackgroundIngestionAfterStartupRepoScan(startupRepoScan, startInstanceIngestion, logger)
    : () => undefined;
  if (!startupRepoScan) {
    startupRepoScanComplete = true;
    updateWarmReadiness();
  }

  // Resolve the startup epoch after critical readiness. A slow git process must
  // not delay mutation safety; health temporarily reports an unknown epoch and
  // rebuild clients continue polling until the real commit is available.
  void readStartupCommit(logger).then((commit) => {
    startupInfo = commit;
    sse.setStartupCommit(commit);
  });

  if (!operationalMutationsAllowed) {
    logger("info", "background_operational_mutations_disabled", {
      instance_role: instance.role,
      allowed_effects: instance.allowed_effects,
    });
  }

  if (instance.role === "main" && operationalMutationsAllowed) {
    try {
      fs.rmSync(getMandibleHomePath("channel"), { recursive: true, force: true });
    } catch (error) {
      logger("warn", "channel_runtime_removal_failed", { error: String(error) });
    }
  }

  // Issue 9b7b2ca — signed operator actions need an enrolled, usable approval
  // key. Surface its absence at startup instead of at the first refusal.
  if (instance.role === "main" && operationalMutationsAllowed && getOperator(db)) {
    void operatorSigning.approvalKeyStatus().then((keys) => {
      const usable = keys.some((key) => key.state === "usable");
      if (!usable) {
        logger("warn", keys.length === 0 ? "approval_key_not_enrolled" : "approval_key_unusable", {
          subsystem: "request",
          states: keys.map((key) => ({ fingerprint: key.credential.fingerprint, state: key.state, detail: key.detail })),
        });
      }
    }, (error: unknown) => {
      logger("warn", "approval_key_status_failed", { error: String(error) });
    });
  }

  // Issue 5886596 — keep the Git reference-transaction guard's projection
  // (protected refs per repository plus operator allowed signers) current.
  // Only the production daemon owns the live projection; previews and copies
  // never write it.
  const protectedBranchGuard = instance.role === "main" && operationalMutationsAllowed
    ? startProtectedBranchGuardProjection({ db, logger })
    : null;

  // Start periodic reaper (marks dead sessions whose PIDs vanished)
  if (operationalMutationsAllowed) {
    reaperTimer.start();
  }

  // Bug: 8a281b3 — periodic work-unit reconciler (dead sessions, abandoned branches, auto-commit)
  const workUnitReconciler = new WorkUnitReconciler(logger);
  const childRetention = new ChildRetentionScheduler(db, logger, {
    effectsAllowed: operationalMutationsAllowed,
    executionOutboxDirectory: executionOutboxDir(socketPath),
    pendingNativeQueue: id => defaultCodexNativeArchiveAdapter.queue(id),
  });
  const detachChildRetention = sse.observeEvents(event => childRetention.observe(event));
  if (operationalMutationsAllowed) {
    workUnitReconciler.start();
    childRetention.start();
  }

  // Start scheduled metadata backups
  if (operationalMutationsAllowed) {
    backupService.reschedule();
    startTrashGcScheduler(db, (level, event, fields) => logger(level, event, fields));
    // Issue ce22a3a — retire unreviewed briefing candidates on a slow cadence.
    startManagedReminderScheduler(db, (level, event, fields) => logger(level, event, fields));
  }

  // Issue: a8d8a31 — prune persisted daemon logs after readiness in bounded,
  // paced passes. Disk-reclaiming VACUUM remains an explicit maintenance task.
  const daemonLogRetention = operationalLogStore
    ? startDaemonLogRetention(operationalLogStore.db, logger, { settingsDb: db })
    : { stop: () => undefined };

  const closeOwned = async () => {
    const authorityDrain = requestQueue.dispose();
    void authorityDrain.catch(() => undefined);
    const ledgerWarmDrain = ledgerWarmTimer?.stop();
    protectedBranchGuard?.stop();
    cancelStartupIngestion();
    const scannerDrain = repoScanner.stop();
    const reaperDrain = reaperTimer.stop();
    // Bug: 645f8a8 — a draining daemon is no longer ready for mutations.
    setDaemonReady(false);
    setDaemonWarm(false);

    await backupService.close();
    try { sessionManager.close(); } catch { /* best effort */ }
    try {
      await conversationControl.close();
    } catch (error) {
      logger("warn", "conversation_control_close_failed", { error: String(error) });
    }
    wss.close();
    detachDashboardBadgePublisher();
    stopNoteRelay();
    sse.closeAll();
    await stopIngestionGracefully();
    stopTrashGcScheduler();
    stopRepoMaintenance();
    stopManagedReminderScheduler();
    await daemonLogRetention.stop();
    await workUnitReconciler.stop();
    detachChildRetention();
    await childRetention.stop();
    navEnricher.stop();
    fileRpcTransport.stop();
    executionOutbox.stop();
    stopWakeWatch();
    await closeLocalSocket();
    await authorityDrain;
    // Bug: 737df04 — destroy all open connections (including SSE streams) before
    // calling server.close(). Without this, server.close() waits indefinitely for
    // long-lived SSE connections to drain, hits the 5s timeout, force-exits, and
    // the port lingers in CLOSE_WAIT state — causing EADDRINUSE on the next start.
    if (typeof (server as { closeAllConnections?: () => void }).closeAllConnections === "function") {
      (server as { closeAllConnections: () => void }).closeAllConnections();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await scannerDrain;
    await reaperDrain;
    clearInterval(healthCheckTimer);
    eventLoopDiagnostics.close();
    await ledgerWarmDrain;
    // Persist the final batch of queued daemon_log rows before the connection
    // closes so recent activity is not lost on a clean shutdown.
    flushDaemonLogger();
    stopDaemonLogger();
    operationalLogStore?.close();
    await ledgerReader.close();
    db.close();
    removePidFile(options.pidFilePath);
    logger("info", "server_stopped");
  };

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = closeOwned();
    void closePromise.catch(() => { closePromise = null; });
    return closePromise;
  };

  if (options.handleSignals !== false) {
    const handle = (signal: string) => {
      logger("info", "signal", { signal });
      void close().catch(error => logger("error", "server_close_failed", { error: String(error) }));
    };
    process.on("SIGINT", handle);
    process.on("SIGTERM", handle);
  }

  return { port: actualPort, server, db, sse, close };
}

function getPort(): number {
  const raw = process.env.MANDIBLE_PORT;
  if (!raw) {
    return DEFAULT_BACKEND_PORT;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : DEFAULT_BACKEND_PORT;
}

function resolveVersion(): string {
  const installed = installedResourceRoot();
  if (installed) return readInstalledRelease(installed).version;
  if (process.env.npm_package_version) {
    return process.env.npm_package_version;
  }
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const rootDir = path.resolve(currentDir, "..");
    const pkgPath = path.join(rootDir, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function resolveMandibleRoot(): string {
  // Walk up from dist/index.js (compiled output) to reach the repo root.
  // __dirname in the compiled file is <repo>/dist/, so two levels up is the repo.
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..");
}

const MANDIBLE_ROOT = resolveMandibleRoot();

function readStartupCommit(logger: Logger): Promise<StartupCommitInfo> {
  const installed = installedResourceRoot();
  if (installed) {
    const { commit, summary, date } = readInstalledRelease(installed).provenance;
    return Promise.resolve({ hash: commit, summary, date });
  }
  return new Promise((resolve) => {
    // Run against the mandible repo root with no path filter — every commit
    // here is a mandible commit. The old path (.config/mcp-servers/mandible/)
    // was the pre-migration dotfiles location and no longer exists.
    execFile("git", ["log", "-1", "--format=%H|%s|%ci"], {
      cwd: MANDIBLE_ROOT,
      encoding: "utf8",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }, (error, stdout) => {
      const raw = stdout.trim();
      const parts = raw.split("|");
      const hash = parts.shift() ?? "";
      const date = parts.length > 0 ? (parts.pop() ?? "") : "";
      const summary = parts.join("|");
      if (error || !hash || !summary || !date) {
        logger("warn", "startup_commit_failed", {
          error: error ? String(error) : `unexpected git log output: ${raw}`,
        });
        resolve({ hash: "unknown", summary: "unknown", date: "" });
        return;
      }
      resolve({ hash, summary, date });
    });
  });
}

function isMain(): boolean {
  const entry = fileURLToPath(import.meta.url);
  return process.argv[1] === entry;
}

function daemonBootTrace(startupEpoch: string): (phase: string) => void {
  if (!isMain()) return () => {};
  const observedAt = Date.now();
  const observedTick = performance.now();
  const timestamp = (value: string | undefined) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 && number <= observedAt ? number : null;
  };
  const launcherPhases = [
    ["native_entry", timestamp(process.env.MANDIBLE_SERVICE_NATIVE_ENTERED_MS)],
    ["installation_verified", timestamp(process.env.MANDIBLE_INSTALLATION_VERIFIED_MS)],
    ["service_entry", timestamp(process.env.MANDIBLE_SERVICE_ENTERED_MS)],
  ] as const;
  const startedAt = timestamp(process.env.MANDIBLE_SERVICE_PROCESS_STARTED_MS)
    ?? launcherPhases[0][1] ?? performance.timeOrigin;
  const elapsedAtObservation = Math.max(0, observedAt - startedAt);
  const emit = (phase: string, time: number, elapsedMs = time - startedAt) => process.stderr.write(`${JSON.stringify({
    level: "info", event: "daemon_boot_phase", phase, time: new Date(time).toISOString(),
    elapsed_ms: elapsedMs, pid: process.pid, startup_epoch: startupEpoch,
  })}\n`);
  emit("process_started", startedAt);
  for (const [phase, time] of launcherPhases) {
    if (time !== null && time >= startedAt) emit(phase, time);
  }
  return (phase) => { emit(phase, Date.now(), elapsedAtObservation + performance.now() - observedTick); };
}

function preflightDaemon(database: string): void {
  if (!path.isAbsolute(database)) throw new Error("Daemon preflight requires the absolute path to an existing database.");
  const db = new SqliteDatabase(database, { readonly: true, fileMustExist: true });
  try {
    const schemaVersion = checkSchemaCompatibility(db);
    process.stdout.write(`${JSON.stringify({ schema: "mandible-daemon-preflight@1", schemaVersion })}\n`);
  } finally { db.close(); }
}

if (isMain()) {
  // Catch unhandled promise rejections — these can silently swallow errors
  // (e.g., in async route handlers) that would otherwise go unnoticed while
  // the process stays alive in a degraded state.
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(`${JSON.stringify({
      level: "error",
      message: "unhandled_rejection",
      error: String(reason),
      time: new Date().toISOString()
    })}\n`);
  });

  const start = async () => {
    const [command, database, ...other] = process.argv.slice(2);
    if (command === "--preflight") {
      if (!database || other.length) throw new Error("Usage: --preflight <absolute database path>");
      preflightDaemon(database);
      return;
    }
    await startDaemon();
  };
  start().catch((error) => {
    process.stderr.write(`${JSON.stringify({ level: "error", message: "fatal", error: String(error) })}\n`);
    process.exit(1);
  });
}
