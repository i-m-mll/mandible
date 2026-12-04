#!/usr/bin/env bun
import fs from "node:fs";
import { createOwnedRun, saveOwnedMetadata, ownedRunIdentityMatches, ownedRunHandle } from "./owned-run.mjs";
import { matchProcess, observeProcess } from './lifecycle-lock.mjs';
import { assertPreviewHomePair, previewBaseDir, previewPaths, verifyPreviewConsumerStopped } from "./preview-custody.mjs";
import { withPreviewLock } from './preview-lock.mjs';
import { previewHost, previewRegistration, reconcilePreviewRegistration, claimPreviewRegistration } from './preview-registration.mjs';
import { retainFromLedger } from './preview-retention.mjs';
import { readHealth, previewPorts } from './preview-port.mjs';
import { PREVIEW_SPACE_POLICY, PREVIEW_SPACE_MARGIN_BYTES, assertStageFits, freeSpaceFloorBytes, sqliteFamilyBytes, volumeSpace } from './preview-space-policy.mjs';
import {
  withPreview, inspectPreview, assertPreviewKnown, exactPreviewRun, discardPreview, PreviewDiscardInterruptedError, previewInstanceId, previewOutsidePaths, persistPreview, stopPreviewProcess,
  reloadLocalFrontDoor, assertOrdinaryPreviewLifecycleAllowed, localSessionAuthorityDir, mandibleHome, readPidFile,
  canonicalPath, isPathWithin, expandHome, run, git, readJsonFile, delay, describeError,
} from './preview-discard.mjs';
import { probeJson } from './local-runtime.mjs';
import https from 'node:https';
import { localCaPaths } from './local-ca-trust.mjs';
import { SOURCE_PATHS, trackedSourceDigest } from './build-revision.mjs';
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

// Issue 24f0316 — the ledger database lives under the durable root now.
// Previews stay in the disposable cache root: they are regenerable copies.
const require = createRequire(import.meta.url);
const { liveDbPath } = require("../cli/mandible-paths.cjs");
import SqliteDatabase from "../src/sqlite.ts";
import { readLastInteraction, recordInteraction } from "../src/preview-interaction.ts";
import { effectsForInstance } from "../src/security/effect-policy.ts";
import { conversationStructureCachePath, CONVERSATION_STRUCTURE_CACHE_VERSION } from "../src/conversations/structure-cache-path.ts";
import { projectConversationCache } from "../src/conversations/structure-cache.ts";

const DEFAULT_DB_PATH = liveDbPath();
const HEALTH_TIMEOUT_MS = 30_000;
const APPLICATION_SHELL_MARKER_RE = /<script\b[^>]*\bid=["']mandible-bootstrap["'][^>]*>/i;
const APPLICATION_SHELL_MAX_BYTES = 512 * 1024;
const LIFECYCLE_REQUIRED = {
  status: ['--root', '--run-id'],
  refresh: ['--root', '--run-id', '--revision'],
  discard: ['--root', '--run-id'],
};
const LIFECYCLE_ARGUMENT_TEXT = { '--root': '--root <preview-root>', '--run-id': '--run-id <id>', '--revision': '--revision <n>' };

function lifecycleSynopsis(commandName) {
  const required = LIFECYCLE_REQUIRED[commandName].map((flag) => LIFECYCLE_ARGUMENT_TEXT[flag]).join(' ');
  return `bun run iab-preview -- ${commandName} ${required} [--json]`;
}

function missingLifecycleArguments(commandName, args) {
  const present = { '--root': args.root, '--run-id': args.runId, '--revision': args.revision };
  return LIFECYCLE_REQUIRED[commandName].filter((flag) => present[flag] === undefined);
}

if (process.argv[1] && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) {
  await runCli();
}

async function runCli() {
  const command = LIFECYCLE_REQUIRED[process.argv[2]] || ["seed-briefing-demo", "seed-agents-review"].includes(process.argv[2])
    ? process.argv[2] : "preview";
  const args = parseArgs(command === "preview" ? process.argv.slice(2) : process.argv.slice(3), command);

  if (args.help) {
    printUsage(command);
    return;
  }
  const missing = LIFECYCLE_REQUIRED[command] ? missingLifecycleArguments(command, args) : [];
  if (missing.length) {
    console.error(`${command} requires ${missing.join(', ')}\nUsage: ${lifecycleSynopsis(command)}`);
    process.exitCode = 2;
    return;
  }

  try {
    if (command === "seed-agents-review" && !args.artifactVersion) {
      throw new Error("seed-agents-review requires --artifact-version");
    }
    assertOrdinaryPreviewLifecycleAllowed();
    let result = command === 'refresh' ? await refreshPreview(args) : command === 'status' ? await previewStatus(args)
      : command === 'discard' ? await discardPreview(args)
      : command === "seed-briefing-demo" ? await seedBriefingDemo(args) : await main(args);
    if (args.native && result.ok && !args.dryRun) {
      const { launchNativePreview } = await import('./native-preview.mjs');
      const native = await launchNativePreview({ ...args, selected: result, project: result.ownership.project, workUnit: result.ownership.workUnit });
      result = { ...result, native };
    }
    printResult(result, args.json);
    if (result.ok === false) process.exitCode = 1;
  } catch (error) {
    const message = describeError(error);
    if (args.json) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`iab-preview failed: ${message}`);
    }
    process.exitCode = 1;
  }
}

export async function main(options) {
  assertOrdinaryPreviewLifecycleAllowed();
  assertPreviewHomePair({ base: previewBaseDir(), home: mandibleHome() });
  const cwd = options.cwd ?? process.cwd();
  const selected = selectPreviewBranch(git(["rev-parse", "--show-toplevel"], { cwd }).stdout.trim(), options).branch;
  const root = previewPaths(selected).root;
  if (options.dryRun) return createOrReusePreview({ ...options, cwd, branch: selected });
  return withPreview(root, preview => launchOrRefresh(preview,
    () => createOrReusePreview({ ...options, cwd, branch: selected, preview })), options.effects);
}

/**
 * Run a launch or refresh and record it as an interaction, also when the launch
 * reuses a running preview. One that fails leaves a running preview or none,
 * unless it could not begin to discard the entry it was replacing, or cannot
 * tell whether its daemon is running. It leaves either as it was.
 */
async function launchOrRefresh(preview, operation) {
  try {
    const result = await operation();
    const recorded = recordInteraction(preview.root);
    if (!recorded.ok) throw new Error(`The preview is running, but its last interaction was not recorded: ${recorded.error}`);
    return result;
  }
  catch (error) {
    if (preview.replacementRefused || ['absent', 'running', 'unknown'].includes(inspectPreview(preview.root).state)) throw error;
    try { await preview.discard(); }
    catch (discardError) { throw new AggregateError([error, discardError], "Preview failed and its discard did not complete"); }
    throw new Error(`${describeError(error)}. The preview was discarded.`, { cause: error });
  }
}

/**
 * A non-protected checkout previews itself in place, whatever its branch;
 * the protected branch, --force-new, or an explicit other --branch previews
 * a separate integration worktree.
 */
function selectPreviewBranch(repoRoot, options) {
  const currentBranch = git(["branch", "--show-current"], { cwd: repoRoot }).stdout.trim();
  const protectedBranch = resolveProtectedBranch(repoRoot);
  if (!options.forceNew && currentBranch && currentBranch !== protectedBranch
    && (!options.branch || options.branch === currentBranch)) {
    return { branch: currentBranch, mode: "current-worktree", protectedBranch };
  }
  if (!currentBranch && !options.forceNew && !options.branch) {
    throw new Error(`HEAD is detached; check out the branch to preview, run from ${protectedBranch}, or pass --force-new.`);
  }
  if (currentBranch === protectedBranch && !options.branch && !options.forceNew
    && !options.ownerProject && !options.ownerWorkUnit) {
    const branches = git(["worktree", "list", "--porcelain"], { cwd: repoRoot }).stdout.split(/\r?\n/)
      .filter(line => line.startsWith("branch refs/heads/integration/"))
      .map(line => line.slice("branch refs/heads/".length));
    const owned = branches.filter(branch => previewWorkUnits(repoRoot, branch).length === 1);
    if (owned.length === 1) return { branch: owned[0], mode: "protected-branch", protectedBranch };
    if (owned.length > 1) throw new Error(`Select the integration preview with --branch: ${owned.join(", ")}`);
    if (!options.dryRun) throw new Error(`No issue-owned integration worktree is available for ${protectedBranch}. Use --branch on an owned integration worktree, or provide --owner-project and --owner-work-unit.`);
  }
  const protectedHead = git(["rev-parse", "--short=7", protectedBranch], { cwd: repoRoot }).stdout.trim();
  const defaultBranch = `integration/mandible-iab-preview-${formatDateStamp(new Date())}-${protectedHead}`;
  return {
    branch: options.branch ?? (options.forceNew ? `${defaultBranch}-${formatTimeStamp(new Date())}` : defaultBranch),
    mode: currentBranch === protectedBranch ? "protected-branch" : "new-integration",
    protectedBranch,
  };
}

async function createOrReusePreview(options) {
  const { cwd } = options;
  const repoRoot = git(["rev-parse", "--show-toplevel"], { cwd }).stdout.trim();
  const worktreeHostRoot = resolveWorktreeHostRoot(repoRoot);
  const selection = selectPreviewBranch(repoRoot, options);
  const { branch, mode, protectedBranch } = selection;

  let worktree = mode === "current-worktree" ? repoRoot : plannedWorktreePath(repoRoot, worktreeHostRoot, branch);
  const preview = previewPaths(branch);
  const sourceDb = path.resolve(expandHome(options.db ?? process.env.MANDIBLE_DB ?? DEFAULT_DB_PATH));

  // The retention function decides whether a running entry is reused or replaced. Any other is replaced.
  const retain = retainFromLedger(path.join(mandibleHome(), 'mandible.db'));
  const current = inspectPreview(preview.root);
  assertPreviewKnown(current);
  const kept = current.state === 'running' && retain(current).keep;
  const reusable = kept && !options.forceNew;

  if (options.dryRun) {
    const existing = !reusable ? null : await healthyExistingPreview(branch, {
      worktree, verifyPublic: options.effects?.verifyPublic,
    });
    const refresh = existing && (existing.health.startup_commit.hash !== git(['rev-parse', 'HEAD'], { cwd: worktree }).stdout.trim()
      || existing.ownership.source?.source_digest !== trackedSourceDigest(worktree));
    return {
      ok: true,
      status: "dry-run",
      mode,
      branch,
      worktree,
      protectedBranch,
      previewRoot: preview.root,
      wouldBuild: existing ? Boolean(refresh) : !options.noBuild,
      wouldCopyDb: false,
      wouldProjectDb: !existing,
      wouldStart: !existing || Boolean(refresh),
      projection: {
        logs: "all rows from 24h plus warn/error rows from 7d",
        conversations: "whole 7d-active/starred/session-linked/referenced/newest-per-project conversations",
        conversationTitleConvergence: "parser-backed convergence on the private copy before daemon start",
      },
      // Port, database copy, and pid file are not chosen until the preview
      // actually starts, so the dry run reports exactly the root-derived part
      // of the contract — from the same definition the launcher pins.
      instanceEnv: previewIsolationEnv(preview.root, sourceDb),
    };
  }

  if (mode === "current-worktree") {
    worktree = repoRoot;
    const existing = reusable ? await healthyExistingPreview(branch, { worktree, verifyPublic: options.effects?.verifyPublic }) : null;
    if (existing) {
      if (options.artifactVersion) throw new Error("Refusing agents review seed: preview is already running; use --force-new for a pre-start seed.");
      const currentHead = git(["rev-parse", "HEAD"], { cwd: worktree }).stdout.trim();
      if (existing.health?.startup_commit?.hash !== currentHead
        || existing.ownership?.source?.source_digest !== trackedSourceDigest(worktree)) {
        return refreshExistingPreview(existing, { branch, worktree, mode, currentHead, options });
      }
      return {
        ...await withBrowserReadyUrl(existing, { pairBrowser: options.pairBrowser }),
        ok: true,
        status: "already-running",
        mode,
        message: "The current worktree already has a healthy preview.",
      };
    }
  } else {
    const selectedWorktree = worktreeForBranch(repoRoot, branch);
    const existing = reusable
      ? await healthyExistingPreview(branch, { worktree: selectedWorktree, verifyPublic: options.effects?.verifyPublic })
      : null;
    if (existing && !options.dryRun) {
      if (options.artifactVersion) throw new Error("Refusing agents review seed: preview is already running; use --force-new for a pre-start seed.");
      if (!selectedWorktree) {
        throw new Error(`Healthy preview metadata exists for ${branch}, but its worktree is not registered.`);
      }
      const currentHead = git(["rev-parse", "HEAD"], { cwd: selectedWorktree }).stdout.trim();
      if (existing.health?.startup_commit?.hash !== currentHead
        || existing.ownership?.source?.source_digest !== trackedSourceDigest(selectedWorktree)) {
        return refreshExistingPreview(existing, {
          branch,
          worktree: selectedWorktree,
          mode,
          currentHead,
          options,
        });
      }
      return {
        ...await withBrowserReadyUrl(existing, { pairBrowser: options.pairBrowser }),
        ok: true,
        status: "already-running",
        mode,
        message: "Preview metadata points to a healthy instance.",
      };
    }
    worktree = plannedWorktreePath(repoRoot, worktreeHostRoot, branch);
  }

  // Checked before anything is allocated. A worktree that does not exist yet is created from a commit.
  if (fs.existsSync(worktree)) assertCommittedSource(worktree);

  const launchingBranch = git(['branch', '--show-current'], { cwd: repoRoot }).stdout.trim();
  const owner = resolvePreviewOwner(fs.existsSync(worktree) ? worktree : repoRoot,
    fs.existsSync(worktree) || launchingBranch === protectedBranch ? branch : launchingBranch, options);
  if (!fs.existsSync(sourceDb)) throw new Error(`Source database does not exist: ${sourceDb}`);
  readInstallationId();
  for (const prerequisite of [path.join(localSessionAuthorityDir(), 'sessions.db'), path.join(localSessionAuthorityDir(), 'Caddyfile'), path.join(mandibleHome(), 'runtime', 'caddy', '2.11.3', 'caddy')]) {
    if (!fs.existsSync(prerequisite)) throw new Error(`Preview gateway prerequisite is missing: ${prerequisite}`);
  }
  bunRuntime(repoRoot);
  if (current.state !== 'absent') {
    const { keep, reason } = await options.preview.discard(current.state === 'running' ? { retain } : {}).catch(error => {
      options.preview.replacementRefused = !(error instanceof PreviewDiscardInterruptedError);
      throw error;
    });
    if (keep) throw new Error(`A preview is already running at ${preview.root}, and ${reason}. Discard it before launching another.`);
  }

  const dbCopy = path.join(preview.root, `mandible-${formatDateTimeForFile(new Date())}.db`);
  const allocation = assertPreviewAllocation(preview.root, sourceDb);
  fs.mkdirSync(preview.root);
  const ownership = createOwnedRun({ root: preview.root, instanceId: previewInstanceId(preview.root), ...owner, disposable: true, outputs: [] });
  ownership.allocation = allocation;
  ownership.lifecycle = { phase: 'allocating' };
  ownership.consumers = [];
  saveOwnedMetadata(preview.metadata, { branch, worktree, previewRoot: preview.root, sourceDb, db: dbCopy, ownership });
  if (mode !== 'current-worktree') worktree = ensureIntegrationWorktree(repoRoot, worktreeHostRoot, branch, protectedBranch, options);
  ownership.revision++;
  saveOwnedMetadata(preview.metadata, { branch, worktree, previewRoot: preview.root, sourceDb, db: dbCopy, ownership });
  if (!options.noBuild) {
    if (options.effects?.build) await options.effects.build(worktree);
    else runBun(worktree, ["run", "--bun", "build"]);
  }
  const build = JSON.parse(fs.readFileSync(path.join(worktree, 'dist', 'build-revision.json'), 'utf8'));
  const actualHead = git(['rev-parse', 'HEAD'], { cwd: worktree }).stdout.trim();
  if (build.commit !== actualHead || build.source_digest !== trackedSourceDigest(worktree)) throw new Error('Preview build does not match selected candidate');
  ownership.source = build;
  ownership.lifecycle.phase = 'projecting';
  ownership.revision++;
  saveOwnedMetadata(preview.metadata, { branch, worktree, previewRoot: preview.root, sourceDb, db: dbCopy, ownership });
  const projection = await (options.effects?.projectSnapshot ?? createProjectedSnapshot)({ sourceDb, dbCopy, worktree, allocation });
  sanitizePreviewDatabase(dbCopy);
  const agentsReview = options.artifactVersion
    ? await materializeProjectedAgentsReview({ worktree, previewRoot: preview.root, db: dbCopy, sourceDb,
      artifactVersionRef: options.artifactVersion })
    : null;

  const stdoutLog = path.join(preview.root, "stdout.log");
  const stderrLog = path.join(preview.root, "stderr.log");
  const pidFile = path.join(preview.root, "mandible.pid");
  const runScript = path.join(preview.root, "run.sh");
  const currentHead = git(["rev-parse", "HEAD"], { cwd: worktree }).stdout.trim();
  if (currentHead !== ownership.source.commit || trackedSourceDigest(worktree) !== ownership.source.source_digest) throw new Error('Candidate source changed during preview preparation');
  const userPreferencesSeed = seedPreviewUserPreferences({
    previewRoot: preview.root,
    sourceRoot: path.join(mandibleHome(), "settings", "users"),
  });
  fs.writeFileSync(stdoutLog, "");
  fs.writeFileSync(stderrLog, "");
  ownership.lifecycle = { ...ownership.lifecycle, phase: 'registering', registration: null };
  const creating = { branch, worktree, previewRoot: preview.root, sourceDb, db: dbCopy, pidFile, port: null, instanceEnv: null, runScript, stdoutLog, stderrLog, ownership };
  const { port } = await claimPreviewRegistration({ home: mandibleHome(), runId: ownership.runId, ports: options.port ? [options.port] : previewPorts(),
    intend: port => {
      creating.port = port;
      creating.instanceEnv = previewInstanceEnv({ port, dbCopy, sourceDb, pidFile, generation: currentHead });
      ownership.lifecycle.registration = previewRegistration(creating.instanceEnv);
      ownership.revision++;
      saveOwnedMetadata(preview.metadata, creating);
      return ownership.lifecycle.registration;
    },
    reload: token => (options.effects?.reloadGateway ?? reloadLocalFrontDoor)(token) });
  writeRunScript(runScript, { worktree, port, dbCopy, sourceDb, pidFile, nodePath: bunRuntime(worktree), stdoutLog, stderrLog, generation: currentHead });
  ownership.state = "active";
  ownership.revision += 1;
  saveOwnedMetadata(preview.metadata, creating);
  await startPreviewProcess({
    runScript,
    worktree,
    port,
    dbCopy,
    sourceDb,
    pidFile,
    stdoutLog,
    stderrLog,
    metadata: creating,
  });
  const health = await waitForPreviewReadiness(
    port,
    {
      head: currentHead,
      dbCopy,
      sourceDb,
      previewRoot: preview.root,
    },
    HEALTH_TIMEOUT_MS,
    stderrLog,
  );
  await (options.effects?.verifyPublic ?? verifyPublicPreview)(creating);
  if (git(['rev-parse', 'HEAD'], { cwd: worktree }).stdout.trim() !== ownership.source.commit
    || trackedSourceDigest(worktree) !== ownership.source.source_digest) throw new Error('Candidate source changed during preview launch');
  ownership.lifecycle.phase = 'ready';
  ownership.revision++;
  const { instanceEnv } = creating;
  replaceSymlink(dbCopy, path.join(preview.root, "current.db"));
  const metadata = {
    ok: true,
    status: "started",
    mode,
    branch,
    worktree,
    protectedBranch,
    port,
    url: `${instanceEnv.MANDIBLE_PUBLIC_ORIGIN}/timeline`,
    db: dbCopy,
    sourceDb,
    projection,
    userPreferencesSeed,
    agentsReview,
    instanceEnv,
    previewRoot: preview.root,
    pidFile,
    stdoutLog,
    stderrLog,
    runScript,
    health,
    startedAt: new Date().toISOString(),
    ownership,
  };

  saveOwnedMetadata(preview.metadata, metadata);
  return await withBrowserReadyUrl(metadata, { pairBrowser: options.pairBrowser });
}

async function seedBriefingDemo(options) {
  const custody = validateBriefingDemoCustody();
  return withPreviewLock(custody.previewRoot, () => seedBriefingDemoLocked(options, custody));
}

async function seedBriefingDemoLocked(options, custody) {
  const recorded = recordInteraction(custody.previewRoot);
  if (!recorded.ok) throw new Error(`The interaction was not recorded: ${recorded.error}`);
  if (!options.noBuild) buildServer(custody.worktree);

  const manifest = await materializeProjectedBriefingDemo(custody);
  return {
    ...manifest,
    ok: true,
    status: manifest.result,
    branch: custody.branch,
    worktree: custody.worktree,
    previewRoot: custody.previewRoot,
    db: custody.db,
    sourceDb: custody.sourceDb,
    artifactRoot: custody.artifactRoot,
  };
}

export async function materializeProjectedAgentsReview(details) {
  const custody = validateProjectedBriefingDemoCustody({
    ...details,
    artifactRoot: details.artifactRoot ?? path.join(details.previewRoot, "agents-review-artifacts"),
  });
  if (!details.artifactVersionRef || !/^artifact-version:[A-Za-z0-9._:-]{7,}$/.test(details.artifactVersionRef)) {
    throw new Error("Refusing agents review seed: artifact version ref is missing or malformed.");
  }
  const priorEnv = {};
  const seedEnv = {
    MANDIBLE_DB: custody.db,
    MANDIBLE_INSTANCE_ROLE: "preview",
    MANDIBLE_INSTANCE_DB_PATH_SOURCE: "iab-preview-copy",
    MANDIBLE_INSTANCE_SOURCE_DB: custody.sourceDb,
  };
  for (const [key, value] of Object.entries(seedEnv)) {
    priorEnv[key] = process.env[key]; process.env[key] = value;
  }
  let db = null;
  try {
    const cacheBust = `?iab-preview-agents-review=${Date.now()}`;
    const [{ openDb }, briefings, artifacts, users] = await Promise.all([
      import(`${pathToFileURL(path.join(custody.worktree, "src", "db.ts")).href}${cacheBust}`),
      import(`${pathToFileURL(path.join(custody.worktree, "src", "feedback", "briefings.ts")).href}${cacheBust}`),
      import(`${pathToFileURL(path.join(custody.worktree, "src", "provider-artifacts.ts")).href}${cacheBust}`),
      import(`${pathToFileURL(path.join(custody.worktree, "src", "users", "store.ts")).href}${cacheBust}`),
    ]);
    db = openDb(custody.db);
    const resolved = artifacts.resolveArtifactIdentity(db, details.artifactVersionRef, "strict-read");
    const version = resolved.status === "resolved" && resolved.target_type === "artifact_version"
      ? resolved.artifact_version : null;
    if (!version || version.source_kind !== "tracked_repo" || version.custody_mode !== "git" || !version.commit_sha) {
      throw new Error("Refusing agents review seed: artifact version must be committed tracked-repo link custody.");
    }
    const operatorId = users.getOperatorId(db);
    if (!operatorId) throw new Error("Refusing agents review seed: configured human operator is unavailable.");
    const receipt = briefings.publishBriefingFromArtifactVersion(db, {
      briefing_key: "agents-incremental-review-prototype",
      title: "Incremental AGENTS review",
      artifact_version_ref: version.id,
      profile: "mandible-briefing.v3",
      responder_user_ids: [operatorId],
    });
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close(); db = null;
    return { schema: "mandible-agents-review-preview@1", result: "seeded", briefing_id: receipt.briefing_id,
      round_id: receipt.round_id, artifact_version_id: receipt.artifact_version_id };
  } finally {
    db?.close();
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

export async function materializeProjectedBriefingDemo(details) {
  const custody = validateProjectedBriefingDemoCustody(details);

  const priorEnv = {};
  const seedEnv = {
    MANDIBLE_DB: custody.db,
    MANDIBLE_ARTIFACT_DIR: custody.artifactRoot,
    MANDIBLE_INSTANCE_ROLE: "preview",
    MANDIBLE_INSTANCE_DB_PATH_SOURCE: "iab-preview-copy",
    MANDIBLE_INSTANCE_SOURCE_DB: custody.sourceDb,
  };
  for (const [key, value] of Object.entries(seedEnv)) {
    priorEnv[key] = process.env[key];
    process.env[key] = value;
  }

  let db = null;
  try {
    const cacheBust = `?iab-preview-seed=${Date.now()}`;
    const [{ openDb }, { prepareRichBriefingDemoPreviewCopy }] = await Promise.all([
      import(`${pathToFileURL(path.join(custody.worktree, "src", "db.ts")).href}${cacheBust}`),
      import(`${pathToFileURL(path.join(custody.worktree, "src", "feedback", "rich-briefing-demo.ts")).href}${cacheBust}`),
    ]);
    db = openDb(custody.db);
    const manifest = prepareRichBriefingDemoPreviewCopy(db, {
      databasePath: custody.db,
      artifactRoot: custody.artifactRoot,
    });
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();
    db = null;
    return manifest;
  } finally {
    db?.close();
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function validateProjectedBriefingDemoCustody(details) {
  if (!details.worktree || !path.isAbsolute(details.worktree) || !fs.existsSync(details.worktree)) {
    throw new Error("Refusing demo materialization: worktree is missing or is not an absolute existing path.");
  }
  const worktree = canonicalPath(details.worktree);
  const previewRoot = canonicalFuturePath(details.previewRoot ?? path.dirname(details.db ?? ""));
  const db = canonicalPath(details.db ?? "");
  const sourceDb = canonicalPath(details.sourceDb ?? "");
  const artifactRoot = canonicalFuturePath(details.artifactRoot ?? path.join(previewRoot, "rich-briefing-demo-artifacts"));
  if (!fs.statSync(worktree).isDirectory()) {
    throw new Error("Refusing demo materialization: worktree is missing or is not a directory.");
  }
  if (!details.db || !path.isAbsolute(details.db) || !fs.existsSync(db) || !fs.statSync(db).isFile() ||
      !isPathWithin(previewRoot, db)) {
    throw new Error("Refusing demo materialization: database is missing or outside the private preview root.");
  }
  if (!details.sourceDb || !path.isAbsolute(details.sourceDb) || !fs.existsSync(sourceDb) ||
      !fs.statSync(sourceDb).isFile() || isPathWithin(previewRoot, sourceDb) || sourceDb === db) {
    throw new Error("Refusing demo materialization: source database is missing, aliases the target, or is inside preview custody.");
  }
  if (!isPathWithin(previewRoot, artifactRoot) || artifactRoot === previewRoot ||
      artifactRoot === canonicalFuturePath(`${details.sourceDb}.artifacts`)) {
    throw new Error("Refusing demo materialization: artifact custody is not isolated inside the private preview root.");
  }
  return { ...details, worktree, previewRoot, db, sourceDb, artifactRoot };
}

function validateBriefingDemoCustody() {
  const cwd = process.cwd();
  const worktree = git(["rev-parse", "--show-toplevel"], { cwd }).stdout.trim();
  const branch = git(["branch", "--show-current"], { cwd: worktree }).stdout.trim();
  const protectedBranch = resolveProtectedBranch(worktree);
  if (!branch || branch === protectedBranch) {
    throw new Error(`Refusing demo seed: current branch must be a non-protected preview branch, got ${branch || "<detached>"}.`);
  }

  const preview = previewPaths(branch);
  if (!fs.existsSync(preview.metadata)) {
    throw new Error(`Refusing demo seed: launcher metadata is missing: ${preview.metadata}`);
  }
  const metadata = readJsonFile(preview.metadata);
  if (!metadata) throw new Error(`Refusing demo seed: launcher metadata is unreadable: ${preview.metadata}`);
  if (metadata.branch !== branch) throw new Error("Refusing demo seed: metadata branch does not match the current branch.");
  if (!metadata.worktree || canonicalPath(metadata.worktree) !== canonicalPath(worktree)) {
    throw new Error("Refusing demo seed: metadata worktree does not match the current worktree.");
  }
  if (!metadata.previewRoot || canonicalPath(metadata.previewRoot) !== canonicalPath(preview.root)) {
    throw new Error("Refusing demo seed: metadata previewRoot does not match the computed launcher preview root.");
  }

  if (!metadata.db || !path.isAbsolute(metadata.db) || !fs.existsSync(metadata.db)) {
    throw new Error("Refusing demo seed: metadata database is missing.");
  }
  const db = canonicalPath(metadata.db);
  const previewRoot = canonicalPath(preview.root);
  if (!isPathWithin(previewRoot, db) || !fs.statSync(db).isFile()) {
    throw new Error("Refusing demo seed: metadata database is outside the computed preview root or is not a file.");
  }
  const currentPath = path.join(previewRoot, "current.db");
  const currentTarget = readSymlinkTarget(currentPath);
  if (!currentTarget || canonicalPath(currentTarget) !== db || path.resolve(currentTarget) !== path.resolve(metadata.db)) {
    throw new Error("Refusing demo seed: current.db does not exactly select the metadata database.");
  }

  const expectedPolicy = {
    MANDIBLE_INSTANCE_ROLE: "preview",
    MANDIBLE_INSTANCE_DB_PATH_SOURCE: "iab-preview-copy",
    MANDIBLE_ALLOWED_EFFECTS: previewIsolationEnv(previewRoot, metadata.sourceDb).MANDIBLE_ALLOWED_EFFECTS,
  };
  for (const [key, value] of Object.entries(expectedPolicy)) {
    if (metadata.instanceEnv?.[key] !== value) {
      throw new Error(`Refusing demo seed: persisted ${key} does not match the preview policy.`);
    }
  }
  const persistedInstance = metadata.health?.instance;
  if (persistedInstance?.role !== "preview" || JSON.stringify(persistedInstance?.allowed_effects) !== expectedPolicy.MANDIBLE_ALLOWED_EFFECTS ||
      persistedInstance?.db_path_source !== "iab-preview-copy") {
    throw new Error("Refusing demo seed: metadata instance policy does not match the persisted preview contract.");
  }
  if (metadata.instanceEnv?.MANDIBLE_DB !== metadata.db) {
    throw new Error("Refusing demo seed: persisted MANDIBLE_DB does not match metadata.db.");
  }
  if (!metadata.sourceDb || !path.isAbsolute(metadata.sourceDb) || !fs.existsSync(metadata.sourceDb)) {
    throw new Error("Refusing demo seed: metadata sourceDb is missing.");
  }
  if (metadata.instanceEnv?.MANDIBLE_INSTANCE_SOURCE_DB !== metadata.sourceDb) {
    throw new Error("Refusing demo seed: persisted MANDIBLE_INSTANCE_SOURCE_DB does not match metadata.sourceDb.");
  }
  const sourceDb = canonicalPath(metadata.sourceDb);
  if (!fs.statSync(sourceDb).isFile() || isPathWithin(previewRoot, sourceDb) ||
      path.resolve(metadata.sourceDb) === path.resolve(metadata.db) || sourceDb === db) {
    throw new Error("Refusing demo seed: sourceDb aliases the target or is not isolated outside the preview root.");
  }
  if (canonicalPath(persistedInstance.db_path ?? "") !== db ||
      canonicalPath(persistedInstance.source_db_path ?? "") !== sourceDb) {
    throw new Error("Refusing demo seed: metadata instance database custody does not match db and sourceDb.");
  }

  const artifactRoot = canonicalFuturePath(path.join(previewRoot, "rich-briefing-demo-artifacts"));
  if (!isPathWithin(previewRoot, artifactRoot) || artifactRoot === previewRoot ||
      artifactRoot === canonicalFuturePath(`${metadata.sourceDb}.artifacts`)) {
    throw new Error("Refusing demo seed: demo artifact custody is not isolated inside the preview root.");
  }
  return { branch, worktree: canonicalPath(worktree), previewRoot, db, sourceDb, artifactRoot };
}

function buildServer(worktree) {
  const typescriptEntry = require.resolve("typescript");
  const compiler = path.join(path.dirname(typescriptEntry), "tsc.js");
  run(bunRuntime(worktree), [compiler, "-p", path.join(worktree, "tsconfig.json")], { cwd: worktree });
}

function parseArgs(argv, commandName) {
  if (LIFECYCLE_REQUIRED[commandName]) return parseLifecycleArgs(argv);
  if (commandName === "seed-briefing-demo") {
    return parseSeedBriefingDemoArgs(argv);
  }

  const options = {
    branch: null,
    db: null,
    dryRun: false,
    forceNew: false,
    help: false,
    json: false,
    noBuild: false,
    pairBrowser: false,
    port: null,
    artifactVersion: null,
    ownerProject: null,
    ownerWorkUnit: null,
  };

  if (commandName === "seed-agents-review") {
    options.artifactVersion = null;
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--native': options.native = true; break;
      case '--new-instance': options.newInstance = true; break;
      case "--owner-project": options.ownerProject = requireValue(argv, ++index, arg); break;
      case "--owner-work-unit": options.ownerWorkUnit = requireValue(argv, ++index, arg); break;
      case "--branch":
        options.branch = requireValue(argv, ++index, arg);
        break;
      case "--db":
        options.db = requireValue(argv, ++index, arg);
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--force-new":
        options.forceNew = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--no-build":
        options.noBuild = true;
        break;
      case "--pair-browser":
        options.pairBrowser = true;
        break;
      case "--port":
        options.port = Number.parseInt(requireValue(argv, ++index, arg), 10);
        if (!Number.isInteger(options.port) || options.port <= 0) {
          throw new Error(`Invalid --port value: ${argv[index]}`);
        }
        break;
      case "--artifact-version":
        options.artifactVersion = requireValue(argv, ++index, arg);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function parseLifecycleArgs(argv) {
  const options = { help: false, json: false };
  const fields = { '--run-id': 'runId', "--root": "root", "--revision": "revision" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--help" || argv[i] === "-h") options.help = true;
    else if (argv[i] === "--json") options.json = true;
    else if (fields[argv[i]]) options[fields[argv[i]]] = requireValue(argv, ++i, argv[i - 1]);
    else throw new Error(`Unknown lifecycle option: ${argv[i]}`);
  }
  return options;
}

export async function previewStatus(options) {
  if (!options.root) throw new Error('status requires --root and --run-id');
  return withPreview(options.root, preview => preview.state === 'absent'
    ? { ok: true, status: 'absent', runId: options.runId }
    : { ...exactPreviewRun(preview, options), ok: true, status: preview.state, lastInteraction: describeLastInteraction(preview.root), handle: { root: preview.root, runId: options.runId } });
}

function describeLastInteraction(root) {
  const last = readLastInteraction(root);
  return last.ok ? { ...last, at: new Date(last.at).toISOString() } : last;
}

function previewWorkUnits(worktree, branch) {
  const found = JSON.parse(run("mandible", ["work-unit", "find", "--repo", worktree, "--branch", branch], { cwd: worktree }).stdout);
  const units = Array.isArray(found) ? found : found.work_units ?? (found.id ? [found] : []);
  return units.filter(unit => unit.state === "open" || unit.state === "committed");
}

function resolvePreviewOwner(worktree, branch, options) {
  if (options.ownerProject && options.ownerWorkUnit) return { project: options.ownerProject, workUnit: options.ownerWorkUnit };
  const project = JSON.parse(run("mandible", ["project", "show", worktree, "--json"], { cwd: worktree }).stdout);
  const active = previewWorkUnits(worktree, branch);
  if (active.length !== 1) {
    throw new Error(`Preview requires one owning delivery work unit, but ${branch} has ${active.length}. `
      + "Run the preview from the worktree of the issue-linked branch it serves (wt new <branch> --issue <id>), "
      + "or pass --owner-project and --owner-work-unit from the ledger.");
  }
  return { project: project.id ?? project.project?.id, workUnit: active[0].id };
}

/**
 * Admit a preview when the volume keeps its free-space floor after this
 * preview's own upper bound: the source ledger and conversation cache it copies.
 */
export function assertPreviewAllocation(root, sourceDb, options = {}) {
  if (!fs.statSync(sourceDb).isFile()) throw new Error("Preview source database must be a file");
  const sourceCache = options.sourceCache ?? sourceConversationStructureCachePath(sourceDb);
  const requiredBytes = sqliteFamilyBytes(sourceDb) + sqliteFamilyBytes(sourceCache) + PREVIEW_SPACE_MARGIN_BYTES;
  const { availableBytes, capacityBytes } = volumeSpace(path.dirname(root), options.volume);
  const floorBytes = freeSpaceFloorBytes(capacityBytes);
  if (availableBytes - requiredBytes < floorBytes) {
    throw new Error(`Preview allocation refused (${PREVIEW_SPACE_POLICY}): this preview needs up to ${formatBytes(requiredBytes)}, `
      + `and ${formatBytes(availableBytes)} available would fall below the free-space floor of ${formatBytes(floorBytes)}. `
      + `Existing previews: ${describePreviewRoots(path.dirname(root))}. Discard a preview you no longer need, or free space elsewhere.`);
  }
  return { schema: PREVIEW_SPACE_POLICY, requiredBytes, availableBytes, floorBytes };
}

function describePreviewRoots(base) {
  const deadline = Date.now() + 5_000;
  const roots = fs.readdirSync(base, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .map(entry => {
      try { return `${entry.name} (${formatBytes(directorySize(path.join(base, entry.name), deadline))})`; }
      catch (error) { return `${entry.name} (unmeasured: ${describeError(error)})`; }
    });
  return roots.length ? roots.join(", ") : "none";
}

function parseSeedBriefingDemoArgs(argv) {
  const options = { help: false, json: false, noBuild: false };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--no-build") options.noBuild = true;
    else throw new Error(`Unknown argument for seed-briefing-demo: ${arg}`);
  }
  return options;
}

function requireValue(argv, index, flag) {
  const value = argv[index];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function printUsage(commandName = "preview") {
  if (LIFECYCLE_REQUIRED[commandName]) {
    console.log(`Usage: ${lifecycleSynopsis(commandName)}\nRefresh requires the current revision, and discards the preview if its daemon cannot be brought back. Discard stops the preview and removes everything its launch created; the worktree stays.`);
    return;
  }
  if (commandName === "seed-agents-review") {
    console.log(`Usage: bun run iab-preview -- seed-agents-review --artifact-version <exact-ref> [options]

Create a launcher-owned preview copy, bind one committed link-custody v3 review artifact,
and only then start the preview daemon. The source database and artifact are never mutated.
`);
    return;
  }
  if (commandName === "seed-briefing-demo") {
    console.log(`Usage: bun run iab-preview -- seed-briefing-demo [--json]

Seed the deterministic rich Briefing fixture into the current integration
branch's launcher-owned preview copy after validating metadata custody.
`);
    return;
  }
  console.log(`Usage: bun run iab-preview -- [options]

Create or reuse an isolated Mandible preview instance.

From any non-protected branch, the current worktree is previewed in place and
its owning project and work unit are inferred from the worktree. From the
protected branch, or with --force-new or another --branch, a separate
integration worktree is created or reused.

Options:
  --json           Print machine-readable result JSON.
  --branch NAME    Preview a separate integration branch with this name.
  --db PATH        Source database to copy. Defaults to MANDIBLE_DB or ~/.mandible/mandible.db.
  --port PORT      Use an explicit preview port.
  --force-new      Do not preview the current worktree; create a new default integration branch/instance.
  --no-build       Skip frozen dependency installation and Bun build.
  --native         Build and open the matching isolated native application.
  --new-instance   Explicitly acquire another native consumer.
  --owner-project <id>  Canonical owning project.
  --owner-work-unit <id>  Exact delivery work unit.
  --pair-browser   Mint one bounded pairing URL for a new browser profile.
  --dry-run        Resolve the plan without creating a DB copy or starting a daemon.
  -h, --help       Show this help.

Lifecycle commands, for a run created above (its result's handle gives the root and run id; status gives the current revision):
${Object.keys(LIFECYCLE_REQUIRED).map((name) => `  ${lifecycleSynopsis(name)}`).join('\n')}
  Run any of them with --help for details.

Default integration branch:
  integration/mandible-iab-preview-<yyyymmdd>-<protected-short-sha>
`);
}

function printResult(result, json) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (result.schema === "mandible-rich-briefing-demo@3") {
    console.log(`Mandible rich Briefing demo ${result.status}`);
    console.log(`SqliteDatabase: ${result.db}`);
    console.log(`Source database: ${result.sourceDb}`);
    console.log(`Artifact custody: ${result.artifactRoot}`);
    console.log(`Briefing: ${result.briefing.id}`);
    return;
  }

  console.log(`Mandible IAB preview ${result.status}`);
  if (result.status === 'refreshed') console.log(`Serving commit: ${result.ownership.source.commit}`);
  else if (result.message) console.log(result.message);
  const url = result.freshUrl ?? result.url;
  if (url) console.log(`URL: ${url}`);
  if (result.pairingUrl) console.log(`Pair new browser: ${result.pairingUrl}`);
  if (result.branch) console.log(`Branch: ${result.branch}`);
  const worktree = typeof result.worktree === "string" ? result.worktree : result.worktree?.path;
  if (worktree) console.log(`Worktree: ${worktree}`);
  const db = result.db ?? result.previewRoot;
  if (db) console.log(`DB: ${db}`);
  if (result.port) console.log(`Port: ${result.port}`);
  if (result.stderrLog) console.log(`Logs: ${result.stderrLog}`);
  const { lastInteraction } = result;
  if (lastInteraction) console.log(`Last interaction: ${lastInteraction.ok ? lastInteraction.at : `${lastInteraction.error} (${lastInteraction.detail})`}`);
}

function resolveProtectedBranch(repoRoot) {
  const hasDevelop = spawnSync("git", ["--no-optional-locks", "rev-parse", "--verify", "--quiet", "develop"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).status === 0;
  return hasDevelop ? "develop" : "main";
}

function resolveWorktreeHostRoot(repoRoot) {
  const commonDir = git(["rev-parse", "--git-common-dir"], { cwd: repoRoot }).stdout.trim();
  const absoluteCommonDir = path.isAbsolute(commonDir) ? commonDir : path.resolve(repoRoot, commonDir);
  if (path.basename(absoluteCommonDir) === ".git") {
    return path.dirname(absoluteCommonDir);
  }
  return repoRoot;
}

function ensureIntegrationWorktree(repoRoot, worktreeHostRoot, branch, base, options) {
  if (!branch.startsWith("integration/")) {
    throw new Error(`Preview branch must start with integration/: ${branch}`);
  }

  const existing = worktreeForBranch(repoRoot, branch);
  if (existing) return existing;

  if (!commandExists("wt")) throw new Error("Mandible previews require the configured wt worktree tool");
  run("wt", ["new", branch, base, '--no-issue', '--skip-setup'], { cwd: worktreeHostRoot });

  const created = worktreeForBranch(repoRoot, branch);
  if (!created) {
    throw new Error(`Created branch ${branch}, but could not locate its worktree.`);
  }
  return created;
}

function plannedWorktreePath(repoRoot, worktreeHostRoot, branch) {
  return worktreeForBranch(repoRoot, branch) ?? path.join(worktreeHostRoot, "worktrees", branch.replaceAll("/", "__"));
}

function worktreeForBranch(repoRoot, branch) {
  const output = git(["worktree", "list", "--porcelain"], { cwd: repoRoot }).stdout;
  let currentPath = null;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length);
    } else if (line === `branch refs/heads/${branch}`) {
      return currentPath;
    }
  }
  return null;
}

/**
 * Which preview-contract environment variables a recorded instance is missing or
 * has wrong.
 *
 * One comparison used two ways: as a reuse gate, where drift means the running
 * instance predates the current isolation contract and must be replaced rather
 * than refreshed, and as the refresh assertion. Keeping it in one place is what
 * makes "an isolated preview" a single definition instead of two that can drift
 * apart — which is how the conversations index came to be shared in the first
 * place.
 */
function previewInstanceEnvDrift(metadata, previewRoot) {
  if (!metadata?.db || !metadata?.sourceDb || !Number.isInteger(metadata.port)) {
    return ["<incomplete preview metadata>"];
  }
  const expected = previewInstanceEnv({
    port: metadata.port,
    dbCopy: metadata.db,
    sourceDb: metadata.sourceDb,
    pidFile: path.join(previewRoot, "mandible.pid"),
    generation: metadata.instanceEnv?.MANDIBLE_BACKEND_GENERATION,
  });
  return Object.entries(expected)
    .filter(([key, value]) => metadata.instanceEnv?.[key] !== value)
    .map(([key]) => key);
}

export async function healthyExistingPreview(branch, expected = {}) {
  const preview = previewPaths(branch);
  if (!fs.existsSync(preview.metadata)) return null;

  const metadata = JSON.parse(fs.readFileSync(preview.metadata, "utf8"));
  if (!metadata.port) return null;

  const readiness = await readPreviewReadiness(metadata.port);
  if (!readiness.ok) return refuseLivePreviewReuse(preview.root, readiness.reason);
  const { health } = readiness;
  if (!metadata.ownership || !ownedRunIdentityMatches(preview.root, metadata.ownership)) return refuseLivePreviewReuse(preview.root, 'owned run lifecycle is not ready: identity is not verified');
  if (!hasExpectedPreviewFileRpc(metadata, health, preview.root)) return refuseLivePreviewReuse(preview.root, "file-RPC custody does not match the selected preview root");
  validatePreviewIdentity(metadata, preview, branch, expected.worktree);
  const drift = previewInstanceEnvDrift(metadata, preview.root);
  if (!hasExpectedPreviewPolicy(health) || drift.length > 0) return refuseLivePreviewReuse(preview.root, `instance policy or environment differs: ${drift.join(", ") || describePreviewPolicy(health)}`);
  if (metadata.ownership.lifecycle?.phase !== 'ready') return refuseLivePreviewReuse(preview.root, 'owned run lifecycle is not ready');
  const { launch } = metadata.ownership.lifecycle;
  const { match, command } = matchProcess(launch);
  if (match !== 'same' || readPidFile(metadata.pidFile) !== launch.pid
    || !command.includes(launch.runtime) || !command.includes('src/index.ts')) throw new Error('Ready preview process identity does not match owned launch');
  await (expected.verifyPublic ?? verifyPublicPreview)(metadata);

  return {
    ...metadata,
    health,
    freshUrl: `${metadata.instanceEnv.MANDIBLE_PUBLIC_ORIGIN}/timeline?fresh=${Date.now()}`,
  };
}

function refuseLivePreviewReuse(root, reason) {
  const preview = inspectPreview(root);
  assertPreviewKnown(preview);
  if (preview.state === 'running') throw new Error(`Existing preview is running but cannot be reused: ${reason}. Discard it before launching another.`);
  return null;
}

export async function refreshPreview(options) {
  if (!options.root || options.revision === undefined) throw new Error("refresh requires --root, --run-id and --revision");
  return withPreview(options.root, async preview => {
    const existing = exactPreviewRun(preview, options);
    assertPreviewKnown(preview);
    if (preview.state !== 'running') throw new Error(`Only a running preview can refresh, and ${preview.reason}. Launch it again.`);
    return launchOrRefresh(preview, () => refreshExistingPreview(existing, { branch: existing.branch, worktree: existing.worktree, mode: existing.mode,
      currentHead: git(["rev-parse", "HEAD"], { cwd: existing.worktree }).stdout.trim(), options }));
  }, options.effects);
}

/** Runs under the preview's lock. The running daemon is untouched until the new build is ready. */
async function refreshExistingPreview(existing, details) {
  assertCommittedSource(details.worktree);
  const preview = previewPaths(details.branch);
  const { effects } = details.options;
  if (!existing.ownership || !ownedRunIdentityMatches(preview.root, existing.ownership)) throw new Error("Refresh requires exact owned run custody");
  for (const consumer of existing.ownership.consumers ?? []) {
    if (consumer.state !== 'released') await withPreviewLock(consumer.root, () => verifyPreviewConsumerStopped(consumer));
  }
  const validated = validateRefreshContract(existing, preview, details);
  const run = existing.ownership;
  if (effects?.build) await effects.build(details.worktree);
  else runBun(details.worktree, ["run", "--bun", "build"]);
  const source = JSON.parse(fs.readFileSync(path.join(details.worktree, "dist", "build-revision.json"), "utf8"));
  if (source.commit !== details.currentHead || source.source_digest !== trackedSourceDigest(details.worktree)) throw new Error("Source changed during refresh build");
  delete existing.message;
  delete existing.previousStartupCommit;
  delete existing.refreshedAt;
  existing.status = 'refreshing'; existing.ok = false;
  run.lifecycle.phase = "refreshing";
  persistPreview(existing);
  await stopPreviewProcess(existing);
  const previous = run.lifecycle.registration;
  const registration = previewRegistration(validated.instanceEnv);
  existing.instanceEnv = validated.instanceEnv;
  run.source = source;
  run.lifecycle.registration = registration;
  persistPreview(existing);
  await reconcilePreviewRegistration({ home: mandibleHome(), runId: run.runId, expected: previous, desired: registration,
    reload: effects?.reloadGateway ?? reloadLocalFrontDoor });
  writeRunScript(validated.runScript, { ...validated, worktree: details.worktree, nodePath: bunRuntime(details.worktree), generation: details.currentHead });
  const started = await startPreviewProcess({ ...validated, worktree: details.worktree, metadata: existing });
  const health = await waitForPreviewReadiness(validated.port, { head: details.currentHead, dbCopy: validated.dbCopy,
    sourceDb: validated.sourceDb, previewRoot: preview.root }, HEALTH_TIMEOUT_MS, validated.stderrLog);
  await (effects?.verifyPublic ?? verifyPublicPreview)(existing);
  if (git(['rev-parse', 'HEAD'], { cwd: details.worktree }).stdout.trim() !== source.commit
    || trackedSourceDigest(details.worktree) !== source.source_digest) throw new Error('Candidate source changed during refresh launch');
  existing.health = health;
  existing.status = "refreshed"; existing.ok = true;
  existing.restartLifecycle = started;
  existing.refreshedAt = new Date().toISOString();
  run.lifecycle.phase = "ready"; run.state = "active";
  persistPreview(existing);
  return withBrowserReadyUrl(existing, { pairBrowser: details.options.pairBrowser });
}

function validatePreviewIdentity(metadata, preview, branch, expectedWorktree) {
  if (metadata.branch !== branch) {
    throw new Error(`Refusing preview reuse: metadata branch ${metadata.branch ?? "<missing>"} does not match ${branch}.`);
  }
  if (expectedWorktree && (!metadata.worktree || canonicalPath(metadata.worktree) !== canonicalPath(expectedWorktree))) {
    throw new Error(
      `Refusing preview reuse: metadata worktree ${metadata.worktree ?? "<missing>"} does not match ${expectedWorktree}.`,
    );
  }
  if (metadata.previewRoot && canonicalPath(metadata.previewRoot) !== canonicalPath(preview.root)) {
    throw new Error(`Refusing preview reuse: metadata preview root does not match ${preview.root}.`);
  }
}

function validateRefreshContract(existing, preview, details) {
  validatePreviewIdentity(existing, preview, details.branch, details.worktree);
  if (!/^[0-9a-f]{40}$/.test(details.currentHead)) {
    throw new Error(`Cannot refresh preview from invalid worktree HEAD: ${details.currentHead}`);
  }
  if (!/^[0-9a-f]{40}$/.test(existing.health?.startup_commit?.hash ?? "")) {
    throw new Error("Cannot refresh preview because health.startup_commit.hash is missing or is not a full commit hash.");
  }

  const port = existing.port;
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("Cannot refresh preview because metadata.port is invalid.");
  }
  const expectedPaths = {
    dbCopy: path.join(preview.root, path.basename(existing.db ?? "")),
    pidFile: path.join(preview.root, "mandible.pid"),
    stdoutLog: path.join(preview.root, "stdout.log"),
    stderrLog: path.join(preview.root, "stderr.log"),
    runScript: path.join(preview.root, "run.sh"),
  };
  if (!existing.db || canonicalPath(existing.db) !== canonicalPath(expectedPaths.dbCopy)) {
    throw new Error("Refusing preview refresh: metadata database is missing or outside the selected preview root.");
  }
  const currentDb = readSymlinkTarget(path.join(preview.root, "current.db"));
  if (!fs.existsSync(existing.db) || !currentDb || canonicalPath(currentDb) !== canonicalPath(existing.db)) {
    throw new Error("Refusing preview refresh: metadata database is missing or current.db does not select it.");
  }
  for (const [key, expectedPath] of Object.entries(expectedPaths)) {
    if (key === "dbCopy") continue;
    if (!existing[key] || canonicalPath(existing[key]) !== canonicalPath(expectedPath)) {
      throw new Error(`Refusing preview refresh: metadata ${key} does not match ${expectedPath}.`);
    }
  }
  if (!existing.sourceDb || !fs.existsSync(existing.sourceDb)) {
    throw new Error("Refusing preview refresh: metadata sourceDb is missing or unreadable.");
  }

  const drift = previewInstanceEnvDrift(existing, preview.root);
  if (drift.length > 0) {
    throw new Error(
      `Refusing preview refresh: persisted ${drift.join(", ")} does not match the required preview contract.`,
    );
  }
  const instanceEnv = previewInstanceEnv({
    port,
    dbCopy: existing.db,
    sourceDb: existing.sourceDb,
    pidFile: expectedPaths.pidFile,
    generation: details.currentHead,
  });
  if (!hasExpectedPreviewFileRpc(existing, existing.health, preview.root)) {
    throw new Error("Refusing preview refresh: preview file-RPC custody is not isolated to the selected preview root.");
  }

  return {
    port,
    ...expectedPaths,
    sourceDb: existing.sourceDb,
    instanceEnv,
  };
}

export async function withBrowserReadyUrl(preview, options = {}) {
  const origin = preview.instanceEnv?.MANDIBLE_PUBLIC_ORIGIN;
  if (!origin) throw new Error("Preview metadata has no registered public origin.");
  const clean = {
    ...preview,
    ...(preview.ownership ? { handle: ownedRunHandle(preview) } : {}),
    freshUrl: `${origin}/timeline?fresh=${Date.now()}`,
    browserEnrollment: "cookie-or-pairing",
  };
  return options.pairBrowser === true
    ? { ...clean, pairingUrl: clean.freshUrl, browserEnrollment: "interactive-pairing" }
    : clean;
}

function canonicalFuturePath(candidatePath) {
  let probe = path.resolve(candidatePath);
  const suffix = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    suffix.unshift(path.basename(probe));
    probe = parent;
  }
  return path.join(canonicalPath(probe), ...suffix);
}

export function bunRuntime(worktree) {
  return run(path.join(worktree, "scripts", "bun-runtime.sh"), [], { cwd: worktree }).stdout.trim();
}

function runBun(worktree, args) {
  const runtime = bunRuntime(worktree);
  return run(runtime, args, { cwd: worktree, env: { ...process.env, PATH: `${path.dirname(runtime)}:${process.env.PATH}` } });
}


export async function createProjectedSnapshot({ sourceDb, dbCopy, worktree, allocation }) {
  const script = path.join(worktree, "scripts", "project-db-snapshot.mjs");
  if (!fs.existsSync(script)) {
    throw new Error(`Projected database extractor does not exist: ${script}`);
  }
  const result = run(bunRuntime(worktree), [
    script,
    "--source", sourceDb,
    "--output", dbCopy,
    "--staging-dir", path.join(path.dirname(dbCopy), ".snapshot-work"),
    "--json",
    ...(allocation ? ["--free-space-floor-bytes", String(allocation.floorBytes)] : []),
  ], { cwd: worktree });
  let projection;
  try {
    projection = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `Projected database extractor returned invalid JSON: ${error instanceof Error ? error.message : error}`,
    );
  }
  const previewRoot = path.dirname(dbCopy);
  const structureCache = await seedProjectedConversationStructureCache({
    sourceCache: sourceConversationStructureCachePath(sourceDb),
    targetCache: previewIsolationEnv(previewRoot, sourceDb).MANDIBLE_CONVERSATION_STRUCTURE_DB,
    projectedDb: dbCopy,
    floorBytes: allocation?.floorBytes,
  });
  const briefingDemo = await materializeProjectedBriefingDemo({
    worktree,
    previewRoot,
    db: dbCopy,
    sourceDb,
  });
  return { ...projection, structureCache, briefingDemo };
}

function sourceConversationStructureCachePath(sourceDb) {
  const override = process.env.MANDIBLE_CONVERSATION_STRUCTURE_DB?.trim();
  return conversationStructureCachePath(sourceDb, override);
}

/** Copy only the exact ready generations owned by the projected ledger. */
export async function seedProjectedConversationStructureCache({ sourceCache, targetCache, projectedDb, preserveExisting = false, signal, floorBytes }) {
  targetCache = conversationStructureCachePath("", targetCache);
  const preserveTarget = preserveExisting && fs.existsSync(targetCache);
  const sourceAvailable = fs.existsSync(sourceCache);
  if (!preserveTarget && !sourceAvailable) {
    return { status: "unavailable", source: sourceCache, target: targetCache, conversations: 0, blocks: 0 };
  }
  fs.mkdirSync(path.dirname(targetCache), { recursive: true });
  const projected = new SqliteDatabase(projectedDb, { readonly: true, fileMustExist: true });
  let manifests;
  try {
    manifests = projected.prepare(`SELECT source.conversation_id, source.current_version_id AS source_version_id,
      source.parser_format, source.parser_version, source.normalization_version, source.redaction_epoch,
      conversation.block_count FROM conversation_sources source JOIN conversations conversation
      ON conversation.id = source.conversation_id WHERE source.current_version_id IS NOT NULL`).all();
  } finally { projected.close(); }
  if (!preserveTarget) {
    const stage = `${targetCache}.partial-${process.pid}-${randomUUID()}.v${CONVERSATION_STRUCTURE_CACHE_VERSION}`;
    const boundBytes = sqliteFamilyBytes(sourceCache) + PREVIEW_SPACE_MARGIN_BYTES;
    assertStageFits({ stage: "projected conversation cache", directory: path.dirname(targetCache), requiredBytes: boundBytes, floorBytes });
    try {
      if (sourceAvailable) {
        await projectConversationCache(sourceCache, stage, manifests, { signal, maxBytes: boundBytes }).catch(error => {
          if (error?.code === "SQLITE_FULL" || /exceeds its byte budget/.test(error?.message ?? "")) {
            const written = sqliteFamilyBytes(stage);
            if (written + 64 * 1024 > boundBytes) throw new Error(`Conversation cache projection exceeded its source-size bound: bound=${boundBytes}, written=${written}`);
          }
          throw error;
        });
      }
      signal?.throwIfAborted();
      const fd = fs.openSync(stage, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(stage, targetCache);
    } finally {
      for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${stage}${suffix}`, { force: true });
    }
  }
  const target = new SqliteDatabase(targetCache);
  try {
    target.pragma('foreign_keys = ON');
    target.prepare('ATTACH DATABASE ? AS projected').run(projectedDb);
    target.prepare(`DELETE FROM cache_conversations WHERE NOT EXISTS (
      SELECT 1 FROM projected.conversation_sources source JOIN projected.conversations conversation
      ON conversation.id = source.conversation_id WHERE source.conversation_id = cache_conversations.conversation_id
      AND source.current_version_id = cache_conversations.source_version_id
      AND source.parser_format = cache_conversations.parser_format AND source.parser_version = cache_conversations.parser_version
      AND source.normalization_version = cache_conversations.normalization_version
      AND source.redaction_epoch = cache_conversations.redaction_epoch AND conversation.block_count = cache_conversations.block_count
    )`).run();
    target.prepare('DETACH DATABASE projected').run();
    return { status: preserveTarget ? 'preserved' : 'seeded', source: sourceCache, target: targetCache,
      conversations: Number(target.prepare('SELECT count(*) AS count FROM cache_conversations WHERE ready = 1').get().count),
      blocks: Number(target.prepare('SELECT count(*) AS count FROM cache_blocks').get().count) };
  } finally { target.close(); }
}

/**
 * Start a preview daemon as an ordinary detached child process.
 *
 * A preview is deliberately unsupervised. It used to be submitted to launchd,
 * which made it a KeepAlive job: it survived being killed, survived deletion of
 * the worktree whose code it was executing, and was never deregistered by any
 * teardown path, because the only `launchctl remove` fired immediately before
 * re-submitting the same label. Eleven such jobs accumulated on one machine,
 * nine of them still running, four relaunch-looping on exit 127 for up to two
 * weeks against scripts that no longer existed.
 *
 * An ephemeral preview that dies should stay dead. `detached` puts it in its
 * own process group so interrupting the launcher's terminal does not take the
 * preview with it, and `unref` lets the launcher exit; neither gives anything
 * the authority to restart it.
 */
async function startPreviewProcess(details) {
  // run.sh is the single definition of how a preview daemon is launched: it
  // pins the full instance env and its own log redirection. Executing it —
  // rather than re-deriving the same spawn inline — keeps one launch contract
  // and leaves a human-runnable artifact for reproducing a preview by hand.
  const child = spawn("/bin/zsh", ['-c', 'IFS= read -r gate || exit 1; [ "$gate" = ready ] || exit 1; exec /bin/zsh "$1"', 'preview-launch', details.runScript], {
    cwd: details.worktree,
    detached: true,
    env: sanitizedLauncherEnv(),
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.unref();
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const observed = observeProcess(child.pid);
  if (!observed) throw new Error('Preview launcher exited before acquisition could be recorded');
  if (!details.metadata?.ownership) throw new Error('Preview launch requires durable run metadata');
  details.metadata.ownership.lifecycle.launch = { pid: child.pid, startedAt: observed.startedAt,
    runScript: details.runScript, runtime: bunRuntime(details.worktree), worktree: details.worktree };
  try { persistPreview(details.metadata); }
  catch (error) { child.stdin.destroy(); throw error; }
  child.stdin.end('ready\n');
  return { mechanism: "detached-child", launcherPid: child.pid ?? null };
}

function writeRunScript(runScript, details) {
  const env = previewInstanceEnv(details);
  fs.mkdirSync(env.MANDIBLE_ARTIFACT_DIR, { recursive: true, mode: 0o700 });
  const content = `#!/bin/zsh
set -euo pipefail
cd ${shellQuote(details.worktree)}
exec env \\
${Object.entries(env).map(([key, value]) => `  ${key}=${shellQuote(String(value))} \\`).join("\n")}
  ${shellQuote(details.nodePath)} src/index.ts >> ${shellQuote(details.stdoutLog)} 2>> ${shellQuote(details.stderrLog)}
`;
  fs.writeFileSync(runScript, content, { mode: 0o755 });
}

/**
 * Every part of the preview contract that follows from the preview root alone.
 * Split out because the dry run has to report the same contract before a port
 * or database copy exists: it used to hand-roll its own copy of this object,
 * which is how it came to advertise a contract missing exactly the three keys
 * whose absence was the leak.
 */
function previewIsolationEnv(previewRoot, sourceDb) {
  const conversationsDir = path.join(previewRoot, "conversations");
  const artifactRoot = path.join(previewRoot, "artifacts");
  return {
    MANDIBLE_INSTANCE_ROLE: "preview",
    MANDIBLE_INSTANCE_DB_PATH_SOURCE: "iab-preview-copy",
    MANDIBLE_INSTANCE_SOURCE_DB: sourceDb,
    MANDIBLE_FILE_RPC_DIR: path.join(previewRoot, "agent-rpc"),
    MANDIBLE_CONFIG_DIR: path.join(previewRoot, "config"),
    // Keep preview client-auth secrets outside disposable cache output.
    MANDIBLE_CLIENT_AUTH_DIR: path.join(previewOutsidePaths({ root: previewRoot }).authority, "client-auth"),
    MANDIBLE_PREVIEW_ROOT: previewRoot,
    MANDIBLE_ARTIFACT_DIR: artifactRoot,
    MANDIBLE_USER_PREFERENCES_DIR: path.join(previewRoot, "settings", "users"),
    MANDIBLE_INSTANCE_SOURCE_ARTIFACT_DIR: path.resolve(
      process.env.MANDIBLE_ARTIFACT_DIR?.trim() || path.join(mandibleHome(), "artifacts"),
    ),
    MANDIBLE_ALLOWED_EFFECTS: JSON.stringify(effectsForInstance("preview", sourceDb)),
    MANDIBLE_WRITABLE_ROOTS: JSON.stringify([previewRoot]),
    // Writable state stays under the preview root, except the client-auth
    // secrets above, which discard removes with it. The ledger copy was isolated from the start; these other
    // paths were missed, so a preview opened the live conversations index
    // read-write and rotated the live daemon's log file.
    MANDIBLE_CONVERSATION_STRUCTURE_DB: path.join(conversationsDir, "structure.db"),
    MANDIBLE_CONVERSATION_CACHE_DB: path.join(conversationsDir, "search-cache.db"),
    MANDIBLE_STDERR_LOG_PATH: path.join(previewRoot, "stderr.log"),
    MANDIBLE_STDOUT_LOG_PATH: path.join(previewRoot, "stdout.log"),
    // Found by watching a real preview's own log: it materialized 38 CLI files
    // into the shared ~/.cache/mandible/cli, overwriting every one
    // unconditionally and stamping the manifest's source_root to a preview
    // worktree that is later deleted. Same leak, fourth shared resource.
    MANDIBLE_CLI_CACHE_DIR: path.join(previewRoot, "cli"),
  };
}

export function previewInstanceEnv(details) {
  const installationId = readInstallationId();
  const root = path.dirname(details.dbCopy);
  const instanceId = previewInstanceId(root);
  return {
    MANDIBLE_PORT: String(details.port),
    MANDIBLE_DB: details.dbCopy,
    MANDIBLE_PID_FILE: details.pidFile,
    MANDIBLE_INSTANCE_ID: instanceId,
    MANDIBLE_SOCKET: details.socket ?? previewOutsidePaths({ root }).socket,
    MANDIBLE_INSTALLATION_ID: installationId,
    MANDIBLE_PUBLIC_ORIGIN: `https://${previewHost(instanceId)}:19421`,
    MANDIBLE_BACKEND_GENERATION: details.generation ?? "preview-generation",
    MANDIBLE_LOCAL_SESSION_AUTHORITY_DIR: localSessionAuthorityDir(),
    MANDIBLE_CONTEXT_VERIFICATION_KEY: path.join(localSessionAuthorityDir(), "context-verification-key.pem"),
    ...previewIsolationEnv(path.dirname(details.dbCopy), details.sourceDb),
  };
}

export function seedPreviewUserPreferences({ previewRoot, sourceRoot = path.join(mandibleHome(), "settings", "users") }) {
  const resolvedPreviewRoot = path.resolve(previewRoot);
  fs.mkdirSync(resolvedPreviewRoot, { recursive: true, mode: 0o700 });
  const canonicalPreviewRoot = fs.realpathSync.native(resolvedPreviewRoot);
  const settingsRoot = path.join(canonicalPreviewRoot, "settings");
  if (fs.existsSync(settingsRoot) && fs.lstatSync(settingsRoot).isSymbolicLink()) {
    throw new Error("Refusing preference seed: preview settings directory is a symlink.");
  }
  fs.mkdirSync(settingsRoot, { recursive: true, mode: 0o700 });
  const targetRoot = path.join(settingsRoot, "users");
  if (fs.existsSync(targetRoot) && fs.lstatSync(targetRoot).isSymbolicLink()) {
    throw new Error("Refusing preference seed: preview user-preferences directory is a symlink.");
  }
  fs.mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(settingsRoot, 0o700);
  fs.chmodSync(targetRoot, 0o700);
  const canonicalTargetRoot = fs.realpathSync.native(targetRoot);
  if (!isPathWithin(canonicalPreviewRoot, canonicalTargetRoot)) {
    throw new Error("Refusing preference seed: preview user-preferences directory escapes its registered root.");
  }

  const resolvedSourceRoot = path.resolve(sourceRoot);
  if (!fs.existsSync(resolvedSourceRoot)) {
    return { sourceRoot: resolvedSourceRoot, targetRoot: canonicalTargetRoot, sourceMissing: true, copied: [], preserved: [] };
  }
  const canonicalSourceRoot = fs.realpathSync.native(resolvedSourceRoot);
  if (!fs.statSync(canonicalSourceRoot).isDirectory()
      || canonicalSourceRoot === canonicalPreviewRoot
      || isPathWithin(canonicalSourceRoot, canonicalPreviewRoot)
      || isPathWithin(canonicalPreviewRoot, canonicalSourceRoot)) {
    throw new Error("Refusing preference seed: source preferences must be a directory outside preview custody.");
  }

  const copied = [];
  const preserved = [];
  for (const entry of fs.readdirSync(canonicalSourceRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[A-Za-z0-9_-]{1,128}(?:\.sidebar-order)?\.json$/.test(entry.name)) continue;
    const sourceFile = path.join(canonicalSourceRoot, entry.name);
    const targetFile = path.join(canonicalTargetRoot, entry.name);
    let existing;
    try {
      existing = fs.lstatSync(targetFile);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`Refusing preference seed: existing preview preference is not a regular file: ${entry.name}`);
      }
      preserved.push(entry.name);
      continue;
    }

    const temporary = path.join(canonicalTargetRoot, `.${entry.name}.${process.pid}.${randomUUID()}.tmp`);
    let fd;
    try {
      fd = fs.openSync(temporary, "wx", 0o600);
      fs.writeFileSync(fd, fs.readFileSync(sourceFile));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      try {
        fs.linkSync(temporary, targetFile);
        copied.push(entry.name);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        const raced = fs.lstatSync(targetFile);
        if (raced.isSymbolicLink() || !raced.isFile()) {
          throw new Error(`Refusing preference seed: concurrent preview preference is not a regular file: ${entry.name}`);
        }
        preserved.push(entry.name);
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      fs.rmSync(temporary, { force: true });
    }
  }
  const dirFd = fs.openSync(canonicalTargetRoot, "r");
  try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  return {
    sourceRoot: canonicalSourceRoot,
    targetRoot: canonicalTargetRoot,
    sourceMissing: false,
    copied: copied.sort(),
    preserved: preserved.sort(),
  };
}

function readInstallationId() {
  const filePath = path.join(mandibleHome(), "config", "client-auth", "authority-id");
  if (!fs.existsSync(filePath)) throw new Error("Local installation authority is missing; run `bun run --bun local-front-door -- initialize` first.");
  const value = fs.readFileSync(filePath, "utf8").trim();
  if (!value) throw new Error("Local installation authority is empty.");
  return value;
}

async function verifyPublicPreview(metadata) {
  const ca = fs.readFileSync(localCaPaths(mandibleHome()).rootCert);
  const origin = metadata.instanceEnv.MANDIBLE_PUBLIC_ORIGIN;
  const response = await probeJson(new URL("/api/health", origin).href, { ca, timeoutMs: 5000 });
  const health = response.document;
  if (!response.ok || health?.instance?.instance_id !== metadata.instanceEnv.MANDIBLE_INSTANCE_ID
      || health?.instance?.backend_generation !== metadata.instanceEnv.MANDIBLE_BACKEND_GENERATION
      || health?.startup_commit?.hash !== metadata.instanceEnv.MANDIBLE_BACKEND_GENERATION
      || !health?.ready || !health?.warm) throw new Error("Public HTTPS preview route does not match selected ready generation");
  const shell = await readPublicBody(new URL("/", origin), ca);
  if (!APPLICATION_SHELL_MARKER_RE.test(shell)) throw new Error("Public preview application shell is missing");
  const assets = referencedPrimaryAssets(shell, metadata.port);
  for (const asset of assets) await readPublicBody(new URL(asset.path, origin), ca);
}

function readPublicBody(url, ca) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { ca }, response => {
      let bytes = 0; const chunks = [];
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`Public preview asset returned ${response.statusCode}`)); return; }
      response.on("data", chunk => { bytes += chunk.length; if (bytes > 8 * 1024 * 1024) request.destroy(new Error("Public asset exceeds probe limit")); else chunks.push(chunk); });
      response.on("end", () => bytes ? resolve(Buffer.concat(chunks).toString("utf8")) : reject(new Error("Public preview asset is empty")));
      response.on("error", reject);
    });
    request.setTimeout(5000, () => request.destroy(new Error("Public preview probe timed out")));
    request.on("error", reject);
  });
}

export function sanitizePreviewDatabase(databasePath) {
  const db = new SqliteDatabase(databasePath);
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
    db.transaction(() => {
      if (tables.has("settings")) {
        db.prepare("DELETE FROM settings WHERE key LIKE '%token%' OR key LIKE '%secret%' OR key LIKE '%credential%'").run();
      }
    })();
  } finally {
    db.close();
  }
}

/**
 * The launcher's own environment with every ambient MANDIBLE_* variable
 * stripped. run.sh sets the full preview contract explicitly; anything else
 * inherited from the invoking shell can only point the preview back at a shared
 * resource, which is the failure this whole path exists to prevent.
 */
export function sanitizedLauncherEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("MANDIBLE_")),
  );
}

export async function waitForPreviewReadiness(port, expected, timeoutMs, stderrLog) {
  const start = Date.now();
  let lastHealth = null;
  let lastShellFailure = null;
  while (Date.now() - start < timeoutMs) {
    const health = await readHealth(port);
    if (health) {
      lastHealth = health;
      if (!hasExpectedPreviewPolicy(health)) {
        throw new Error(
          `Preview on port ${port} became healthy without preview/reject instance policy: ` +
          `${describePreviewPolicy(health)}`,
        );
      }
      if (hasExpectedPreviewReadiness(health, expected)) {
        const shellReadiness = await probeApplicationShell(port);
        if (shellReadiness.ok) return health;
        lastShellFailure = shellReadiness.reason;
      }
    }
    await delay(500);
  }

  const tail = fs.existsSync(stderrLog)
    ? fs.readFileSync(stderrLog, "utf8").split(/\r?\n/).slice(-80).join("\n")
    : "";
  const observed = lastHealth?.startup_commit?.hash ?? "unavailable";
  throw new Error(
    `Preview on port ${port} did not become ready and warm at ${expected.head} with the persisted isolation contract; ` +
    `last startup commit was ${observed}.` +
    `${lastShellFailure ? ` Last shell failure: ${lastShellFailure}.` : ""}` +
    `${tail ? `\nRecent stderr:\n${tail}` : ""}`,
  );
}

async function readPreviewReadiness(port) {
  const health = await readHealth(port);
  if (!health) return { ok: false, reason: "/api/health did not return valid JSON" };
  const shell = await probeApplicationShell(port);
  if (!shell.ok) return { ok: false, reason: shell.reason, health, shell };
  return { ok: true, health, shell };
}

async function probeApplicationShell(port) {
  const shell = await readHttpBody(port, "/", APPLICATION_SHELL_MAX_BYTES);
  if (!shell) return { ok: false, reason: "application root did not respond" };
  if (shell.status !== 200) return { ok: false, reason: `application root returned HTTP ${shell.status}` };
  if (!/^text\/html(?:;|$)/i.test(shell.contentType)) {
    return { ok: false, reason: `application root returned ${shell.contentType || "no content type"}, not HTML` };
  }
  if (!APPLICATION_SHELL_MARKER_RE.test(shell.body)) {
    return { ok: false, reason: "application root is missing the mandible-bootstrap marker" };
  }

  const assets = referencedPrimaryAssets(shell.body, port);
  if (!assets.some((asset) => asset.kind === "javascript")) {
    return { ok: false, reason: "application shell references no primary JavaScript asset" };
  }
  if (!assets.some((asset) => asset.kind === "css")) {
    return { ok: false, reason: "application shell references no primary CSS asset" };
  }
  for (const asset of assets) {
    const result = await readHttpStatus(port, asset.path);
    if (!result || result.status !== 200) {
      return {
        ok: false,
        reason: `${asset.kind} asset ${asset.path} returned ${result ? `HTTP ${result.status}` : "no response"}`,
      };
    }
    const expectedType = asset.kind === "javascript" ? /(?:javascript|ecmascript)/i : /^text\/css(?:;|$)/i;
    if (!expectedType.test(result.contentType)) {
      return {
        ok: false,
        reason: `${asset.kind} asset ${asset.path} returned ${result.contentType || "no content type"}`,
      };
    }
  }
  return { ok: true, marker: "mandible-bootstrap", assets };
}

function referencedPrimaryAssets(html, port) {
  const origin = `http://127.0.0.1:${port}`;
  const assets = [];
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = htmlAttribute(match[0], "rel")?.toLowerCase().split(/\s+/) ?? [];
    const href = htmlAttribute(match[0], "href");
    if (href && rel.includes("stylesheet")) assets.push({ kind: "css", ref: href });
  }
  for (const match of html.matchAll(/<script\b[^>]*>/gi)) {
    const src = htmlAttribute(match[0], "src");
    if (src) assets.push({ kind: "javascript", ref: src });
  }
  return [...new Map(assets.map((asset) => {
    let resolved;
    try {
      resolved = new URL(asset.ref, `${origin}/`);
    } catch {
      return [`invalid:${asset.kind}:${asset.ref}`, { ...asset, path: asset.ref }];
    }
    const sameOrigin = resolved.origin === origin;
    const requestPath = sameOrigin ? `${resolved.pathname}${resolved.search}` : resolved.href;
    return [`${asset.kind}:${requestPath}`, { ...asset, path: requestPath, sameOrigin }];
  })).values()].filter((asset) => asset.sameOrigin !== false);
}

function htmlAttribute(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, "i"));
  return match?.[2] ?? null;
}

function readHttpBody(port, requestPath, maxBytes) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: requestPath, timeout: 1_000 }, (res) => {
      let body = "";
      let bytes = 0;
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBytes) {
          req.destroy();
          resolve(null);
          return;
        }
        body += chunk;
      });
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        contentType: String(res.headers["content-type"] ?? ""),
        body,
      }));
    });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
  });
}

function readHttpStatus(port, requestPath) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: requestPath, timeout: 1_000 }, (res) => {
      const result = {
        status: res.statusCode ?? 0,
        contentType: String(res.headers["content-type"] ?? ""),
      };
      res.resume();
      res.on("end", () => resolve(result));
    });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
  });
}

function hasExpectedPreviewPolicy(health) {
  return health?.instance?.role === "preview" &&
    Array.isArray(health.instance.allowed_effects) &&
    typeof health.instance.source_db_path === "string" &&
    health.instance.allowed_effects.join(",") === effectsForInstance("preview", health.instance.source_db_path).join(",");
}

function hasExpectedPreviewFileRpc(metadata, health, previewRoot) {
  const expected = canonicalPath(path.join(previewRoot, "agent-rpc"));
  const candidates = [
    metadata?.instanceEnv?.MANDIBLE_FILE_RPC_DIR,
    health?.file_rpc_dir,
  ].filter(Boolean).map(canonicalPath);
  return candidates.length > 0 && candidates.every((candidate) => candidate === expected);
}

function hasExpectedPreviewReadiness(health, expected) {
  return health?.ready === true &&
    health?.warm === true &&
    health?.startup_commit?.hash === expected.head &&
    hasExpectedPreviewPolicy(health) &&
    canonicalPath(health?.instance?.db_path ?? "") === canonicalPath(expected.dbCopy) &&
    health?.instance?.db_path_source === "iab-preview-copy" &&
    canonicalPath(health?.instance?.source_db_path ?? "") === canonicalPath(expected.sourceDb) &&
    canonicalPath(health?.file_rpc_dir ?? "") === canonicalPath(path.join(expected.previewRoot, "agent-rpc"));
}

function describePreviewPolicy(health) {
  const role = health?.instance?.role ?? "unknown";
  const policy = health?.instance?.allowed_effects?.join(",") ?? "unknown";
  return `role=${role}, allowed_effects=${policy}`;
}


function readSymlinkTarget(linkPath) {
  try {
    const target = fs.readlinkSync(linkPath);
    return path.isAbsolute(target) ? target : path.resolve(path.dirname(linkPath), target);
  } catch {
    return null;
  }
}

function directorySize(targetPath, deadline = Date.now() + 5_000) {
  if (Date.now() >= deadline) throw new Error(`Preview size inspection exceeded its bound; owner inspection required: ${targetPath}`);
  let total = 0;
  for (const dirent of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const entryPath = path.join(targetPath, dirent.name);
    if (dirent.isDirectory()) {
      total += directorySize(entryPath, deadline);
    } else if (dirent.isFile()) {
      total += fs.statSync(entryPath).size;
    } else if (dirent.isSymbolicLink()) {
      total += fs.lstatSync(entryPath).size;
    }
  }
  return total;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = units.shift();
  while (value >= 1024 && units.length > 0) {
    value /= 1024;
    unit = units.shift();
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${unit}`;
}

/** A preview's revision names the commit it was built from, so it is built only from committed sources. */
function assertCommittedSource(worktree) {
  const status = git(["status", "--porcelain", "--untracked-files=all", "--", ...SOURCE_PATHS], { cwd: worktree });
  const dirty = status.stdout.split("\n").filter(Boolean).map((line) => line.slice(3));
  if (dirty.length) throw new Error(`Refusing preview build: commit these changes in ${worktree} first: ${dirty.join(", ")}`);
}

function commandExists(command) {
  return spawnSync("sh", ["-lc", `command -v ${shellQuote(command)} >/dev/null 2>&1`], {
    stdio: "ignore",
    timeout: 5000,
  }).status === 0;
}

function replaceSymlink(target, linkPath) {
  try {
    fs.unlinkSync(linkPath);
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
  fs.symlinkSync(target, linkPath);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}


function formatDateStamp(date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("");
}

function formatTimeStamp(date) {
  return [
    String(date.getHours()).padStart(2, "0"),
    String(date.getMinutes()).padStart(2, "0"),
    String(date.getSeconds()).padStart(2, "0"),
  ].join("");
}

function formatDateTimeForFile(date) {
  return `${formatDateStamp(date)}-${formatTimeStamp(date)}`;
}
