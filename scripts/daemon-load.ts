#!/usr/bin/env bun
// Replayable daemon load: a daemon of this checkout on a copy of a ledger snapshot,
// under a transcript replay, a request swarm and the stall probe at
// once. Docs: docs/daemon-stall-profiling.md ("Replayable load").
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import SqliteDatabase from "../src/sqlite.ts";
import { getMandibleCacheDir } from "../src/platform-paths.ts";
import { resolveLedgerDbPath } from "../src/db-read.ts";
import { conversationStructureCachePath } from "../src/conversations/structure-cache-path.ts";
import { EVENT_LOOP_STALL_BUDGET_MS } from "../src/runtime-health-contract.ts";
import { evictFileCache } from "./evict-file-cache.ts";
import {
  bunRuntime,
  previewInstanceEnv,
  sanitizedLauncherEnv,
  sanitizePreviewDatabase,
  seedPreviewUserPreferences,
  seedProjectedConversationStructureCache,
} from "./iab-preview.mjs";
import { sqliteFamilyBytes } from "./preview-space-policy.mjs";
import { fitsFreeSpace, volumeSpace } from "../src/free-space.ts";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage: bun scripts/daemon-load.ts --transcript <session dir> [--transcript …] [options]

Starts a daemon of this checkout on a copy of a ledger snapshot and runs, for
--duration seconds: a replay of the given Claude transcripts (with their
subagents) into a private projects root, a request swarm at production's rates, and
scripts/daemon-stall-probe.mjs. Prints one JSON report on stdout.

  --transcript <dir>     A Claude session directory, ~/.claude/projects/<key>/<uuid>;
                         its <uuid>.jsonl and subagents/ are replayed (repeatable)
  --from <iso>           Original time at which the replay starts (default: the
                         latest transcript time minus the replayed span)
  --speed <x>            Original seconds replayed per wall second (default 10)
  --rewrite-main-s <n>   Rewrite each session transcript every n original
                         seconds, grown or not, forcing a full re-ingestion
                         (default 5; 0 disables)
  --rewrite-subagent-s <n>  Rewrite a subagent transcript that grew at most
                         every n original seconds (default 90; 0 disables)
  --duration <s>         Measured wall seconds (default 300)
  --rate-scale <x>       Multiply the swarm's production request rates (default 1)
  --evict                Evict the ledger copy and its WAL from the OS file
                         cache as the window opens (macOS), so the run starts
                         with cold ledger reads
  --probe-interval-ms <n>  Stall probe cadence (default 20)
  --snapshot <file>      A ledger snapshot from \`mandible db backup <label>\`
                         (.db.zst or .db); required, and never modified
  --checkout <dir>       Checkout whose daemon runs (default: this one)
  --keep                 Keep the run directory (daemon logs, copies)`;

const { values: opts } = parseArgs({
  options: {
    transcript: { type: "string", multiple: true, default: [] },
    from: { type: "string" },
    speed: { type: "string", default: "10" },
    "rewrite-main-s": { type: "string", default: "5" },
    "rewrite-subagent-s": { type: "string", default: "90" },
    duration: { type: "string", default: "300" },
    "rate-scale": { type: "string", default: "1" },
    evict: { type: "boolean", default: false },
    "probe-interval-ms": { type: "string", default: "20" },
    snapshot: { type: "string" },
    checkout: { type: "string" },
    keep: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (opts.help) { console.log(USAGE); process.exit(0); }
const REPO_ROOT = path.resolve(opts.checkout ?? SCRIPT_ROOT);

function fail(message: string): never {
  console.error(`daemon-load: ${message}`);
  process.exit(2);
}
function number(name: keyof typeof opts, min = 0): number {
  const value = Number(opts[name]);
  if (!Number.isFinite(value) || value < min) fail(`--${name} must be a number ≥ ${min}`);
  return value;
}
const speed = number("speed", 0.001);
const rewriteMainMs = number("rewrite-main-s") * 1000;
const rewriteSubagentMs = number("rewrite-subagent-s") * 1000;
const durationMs = number("duration", 1) * 1000;
const rateScale = number("rate-scale", 0.001);
const probeIntervalMs = number("probe-interval-ms", 1);
if (opts.transcript.length === 0) fail("at least one --transcript is required");
if (!opts.snapshot) fail("--snapshot is required; take one with `mandible db backup daemon-load`");
const log = (message: string) => console.error(`daemon-load: ${message}`);

// --- transcripts ------------------------------------------------------------

/** One source file, split into lines with the time each line was written. */
interface Source {
  relative: string;
  bytes: Buffer;
  /** Byte offset of the end of each line (after its newline). */
  ends: number[];
  times: number[];
}

function lineTime(line: string): number | null {
  const match = /"timestamp":"([^"]+)"/.exec(line);
  if (!match) return null;
  const time = Date.parse(match[1]);
  return Number.isFinite(time) ? time : null;
}

/** Lines without a timestamp take the previous line's time, or the first one's. */
function loadSource(bytes: Buffer, relative: string): Source | null {
  const ends: number[] = [];
  const stamps: (number | null)[] = [];
  let start = 0;
  for (;;) {
    const newline = bytes.indexOf(10, start);
    if (newline < 0) break;
    ends.push(newline + 1);
    stamps.push(lineTime(bytes.toString("utf8", start, Math.min(newline, start + 4096))));
    start = newline + 1;
  }
  const first = stamps.find((time): time is number => time !== null);
  if (first === undefined) return null;
  let current = first;
  const times = stamps.map((time) => (current = time ?? current));
  return { relative, bytes, ends, times };
}

/**
 * The ledger copy already holds these sessions at their original paths, so a
 * copy with the same ids would be ingested as an alias of the original file.
 * The session and agent ids are replaced, in names and contents, by fresh ids
 * of the same length: the copies are new conversations, as they were on the
 * replayed day, and every line keeps its byte length.
 */
function freshIds(ids: string[]): (bytes: Buffer) => Buffer {
  const fresh = new Map(ids.map((id) => {
    const hex = createHash("sha256").update(`daemon-load:${id}`).digest("hex");
    return [id, id.includes("-")
      ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
      : `a${hex.slice(0, id.length - 1)}`];
  }));
  const pattern = new RegExp([...fresh.keys()].join("|"), "g");
  return (bytes) => Buffer.from(bytes.toString("latin1").replace(pattern, (id) => fresh.get(id)!), "latin1");
}

/** A session's transcript, its subagents, and the static files beside them, under fresh ids. */
function loadSession(dir: string): { sources: Source[]; statics: { relative: string; bytes: Buffer }[]; key: string } {
  const session = path.resolve(dir);
  const key = path.basename(path.dirname(session));
  const main = `${session}.jsonl`;
  if (!fs.existsSync(main)) fail(`no transcript ${main}`);
  const files = [main, ...fs.readdirSync(session, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name))];
  const agents = files.flatMap((file) => /^agent-(a[0-9a-f]{8,})\.jsonl$/.exec(path.basename(file))?.[1] ?? []);
  const rewrite = freshIds([path.basename(session), ...agents]);
  const sources: Source[] = [];
  const statics: { relative: string; bytes: Buffer }[] = [];
  for (const file of files) {
    const relative = rewrite(Buffer.from(path.relative(path.dirname(session), file), "latin1")).toString("latin1");
    const bytes = rewrite(fs.readFileSync(file));
    if (file.endsWith(".jsonl")) {
      const source = loadSource(bytes, relative);
      if (source) sources.push(source);
    } else statics.push({ relative, bytes });
  }
  return { sources, statics, key };
}

// --- ledger copy ------------------------------------------------------------

/** The snapshot's bytes into the run; an uncompressed one is cloned. */
async function copySnapshot(snapshot: string, target: string) {
  if (!fs.existsSync(snapshot)) fail(`no snapshot ${snapshot}`);
  if (snapshot.endsWith(".zst")) {
    await pipeline(fs.createReadStream(snapshot, { highWaterMark: 1 << 20 }), zlib.createZstdDecompress(), fs.createWriteStream(target, { mode: 0o600 }));
  } else fs.copyFileSync(snapshot, target, fs.constants.COPYFILE_FICLONE);
}

interface Fixtures {
  issues: string[];
  providerSessions: string[];
  sessions: string[];
  searches: string[];
  commentIssue: string;
}

/**
 * The swarm's inputs. Searches follow the agent-failure hook's
 * `issue search <head> <two terms> --status open --limit 3`; the broad ones
 * are the expressions measured at 10–13 s on 10 Dec.
 */
function readFixtures(dbPath: string): Fixtures {
  const db = new SqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
  try {
    const issues = (db.prepare("SELECT short_id FROM ledger_issues WHERE short_id != '' AND deleted_at IS NULL").all() as { short_id: string }[])
      .map((row) => row.short_id);
    for (const id of HOT_ISSUES.map(([hot]) => hot)) if (!issues.includes(id)) fail(`the snapshot has no issue ${id}`);
    const providerSessions = (db.prepare("SELECT session_id FROM conversations WHERE source = 'claude_code' ORDER BY started_at DESC LIMIT 24").all() as { session_id: string }[])
      .map((row) => row.session_id);
    const sessions = (db.prepare("SELECT id FROM sessions ORDER BY updated_at DESC LIMIT 12").all() as { id: string }[]).map((row) => row.id);
    const commentIssue = (db.prepare(`SELECT i.short_id FROM ledger_issues i JOIN ledger_comments c ON c.issue_id = i.id
      WHERE i.short_id != '' GROUP BY i.id ORDER BY count(*) DESC LIMIT 1`).get() as { short_id: string } | undefined)?.short_id;
    if (!commentIssue || providerSessions.length === 0 || sessions.length === 0) fail("the snapshot has no commented issue, conversation or session");
    const hook = (q: string) => `q=${encodeURIComponent(q)}&status=open&limit=3`;
    const all = (q: string) => `q=${encodeURIComponent(q)}&status=all&limit=20`;
    const searches = [hook("mandible issue"), hook("mandible"), all("mandible issue"), hook("mandible overview feedbax"),
      hook("killed mandible"), all("daemon stall"), hook("timeout socket"), all("ingestion worker"), hook("worktree merge")];
    return { issues, providerSessions, sessions, searches, commentIssue };
  } finally { db.close(); }
}

// --- HTTP over the run's socket --------------------------------------------

interface Reply { status: number; ms: number; body: string; error?: string }

function request(socketPath: string, agent: http.Agent, method: string, url: string, body?: unknown, timeoutMs = 300_000): Promise<Reply> {
  const started = performance.now();
  return new Promise((resolve) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const done = (status: number, text: string, error?: string) =>
      resolve({ status, ms: performance.now() - started, body: text, ...(error ? { error } : {}) });
    const req = http.request({ socketPath, agent, path: url, method, headers: {
      host: "localhost",
      ...(payload === null ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
    } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => done(res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8")));
      res.on("error", (error) => done(res.statusCode ?? 0, "", error.message));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on("error", (error) => done(0, "", error.message));
    req.end(payload ?? undefined);
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Free space a run leaves on its volume, for the production daemon that shares it. */
const RUN_FREE_FLOOR_BYTES = 3 * 1024 ** 3;
const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);

function percentile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
}

// --- replay -----------------------------------------------------------------

/**
 * Appends each source's lines to its copy when the replay clock passes their
 * time, and asks the daemon to ingest the copy the way the Claude hooks do.
 * A rewrite drops the copy's last line and has it ingested before the line is
 * appended again: the checkpoint's tail no longer matches, so the daemon
 * re-ingests the whole file, and the copy still ends byte-identical.
 *
 * A daemon that only queues a nudge (202 `queued`) may coalesce it or skip
 * an unchanged file without logging, so a nudged copy is pending until the
 * ledger's ingest checkpoint for it reaches the copy's current length.
 */
class IngestState {
  private readonly db: InstanceType<typeof SqliteDatabase>;
  private readonly statement;

  constructor(dbPath: string) {
    this.db = new SqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
    this.statement = this.db.prepare("SELECT byte_offset FROM conversation_ingest_state WHERE file_path = ?");
  }

  caughtUp(file: string, length: number): boolean {
    return (this.statement.get(file) as { byte_offset: number } | undefined)?.byte_offset === length;
  }

  close() { this.db.close(); }
}

class Replay {
  readonly files: { source: Source; target: string; cursor: number; written: number; dirty: boolean;
    inFlight: boolean; lastNudge: number; lastRewrite: number; holdUntilNudged: boolean; queuedAt: number | null; rewrites: number; rewrittenAt: number[] }[];
  readonly nudges = new Map<string, number>();
  nudgeErrors = 0;
  rewrites = 0;
  linesWritten = 0;
  private readonly agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

  constructor(sources: { source: Source; target: string }[], private readonly socketPath: string, readonly state: IngestState) {
    this.files = sources.map(({ source, target }) => ({ source, target, cursor: 0, written: 0, dirty: false,
      inFlight: false, lastNudge: 0, lastRewrite: 0, holdUntilNudged: false, queuedAt: null, rewrites: 0, rewrittenAt: [] }));
  }

  /** Clears the files whose queued ingestion the daemon has logged. */
  private settle(): void {
    for (const file of this.files) {
      if (file.queuedAt !== null && !file.dirty && this.state.caughtUp(file.target, file.written)) {
        file.queuedAt = null;
        file.holdUntilNudged = false;
      }
    }
  }

  /** Writes every line before `time`; returns the files that now exist. */
  seed(time: number): string[] {
    const seeded: string[] = [];
    for (const file of this.files) {
      while (file.cursor < file.source.ends.length && file.source.times[file.cursor] < time) file.cursor++;
      if (file.cursor === 0) continue;
      fs.mkdirSync(path.dirname(file.target), { recursive: true });
      fs.writeFileSync(file.target, file.source.bytes.subarray(0, file.source.ends[file.cursor - 1]));
      file.written = file.source.ends[file.cursor - 1];
      seeded.push(file.target);
    }
    return seeded;
  }

  advance(time: number, now: number): void {
    this.settle();
    for (const file of this.files) {
      if (!file.holdUntilNudged) this.step(file, time);
      if (file.dirty && !file.inFlight && now - file.lastNudge >= 250) void this.nudge(file, now);
    }
  }

  /** Appends the copy's due lines and rewrites it when its period has passed. */
  private step(file: Replay["files"][number], time: number): void {
    const grew = this.append(file, time);
    const main = !file.source.relative.includes(path.sep);
    const period = main ? rewriteMainMs : rewriteSubagentMs;
    if (period > 0 && file.cursor > 1 && !file.inFlight && file.queuedAt === null && (main || grew) && time - file.lastRewrite >= period) {
      file.cursor -= 1;
      file.written = file.source.ends[file.cursor - 1];
      fs.truncateSync(file.target, file.written);
      file.lastRewrite = time;
      file.holdUntilNudged = true;
      file.dirty = true;
      this.rewrites++;
      file.rewrites++;
      file.rewrittenAt.push(Date.now());
    }
  }

  /** Appends the lines written by `time`; true when there were any. */
  private append(file: Replay["files"][number], time: number): boolean {
    let end = file.cursor;
    while (end < file.source.ends.length && file.source.times[end] <= time) end++;
    if (end > file.cursor) {
      const from = file.cursor === 0 ? 0 : file.source.ends[file.cursor - 1];
      if (file.cursor === 0) fs.mkdirSync(path.dirname(file.target), { recursive: true });
      fs.appendFileSync(file.target, file.source.bytes.subarray(from, file.source.ends[end - 1]));
      this.linesWritten += end - file.cursor;
      file.cursor = end;
      file.written = file.source.ends[end - 1];
      file.dirty = true;
      return true;
    }
    return false;
  }

  async nudge(file: Replay["files"][number], now: number): Promise<void> {
    file.inFlight = true;
    file.dirty = false;
    file.lastNudge = now;
    const sent = Date.now();
    const reply = await request(this.socketPath, this.agent, "POST", "/api/hooks/ingest-nudge", { transcriptPath: file.target });
    let status = `HTTP ${reply.status}`;
    if (reply.status === 202) {
      try { status = (JSON.parse(reply.body) as { status: string }).status; } catch { status = "unparsed"; }
    } else this.nudgeErrors++;
    this.nudges.set(status, (this.nudges.get(status) ?? 0) + 1);
    if (status === "rate_limited") file.dirty = true;
    else if (status === "queued") file.queuedAt = sent;
    else file.holdUntilNudged = false;
    file.inFlight = false;
  }

  /** Nudges until every copy is ingested; fails after `timeoutMs`. */
  async drain(timeoutMs = 600_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      this.settle();
      const pending = this.files.filter((file) => file.inFlight || file.dirty || file.queuedAt !== null);
      if (pending.length === 0) return;
      if (Date.now() > deadline) throw new Error(`ingestion did not settle: ${pending.length} copies pending, e.g. ${pending[0].target}`);
      for (const file of pending) if (file.dirty && !file.inFlight) void this.nudge(file, Date.now());
      await sleep(250);
    }
  }

  close() { this.agent.destroy(); }
}

// --- request swarm ----------------------------------------------------------

/** Seconds of production's log the route counts below were taken from: 10 Dec 04:12Z–04:57Z. */
const MIX_WINDOW_S = 2700;
/** Issues read far more often than the rest in that window, with their read counts. */
const HOT_ISSUES: [string, number][] = [["91db2e1", 1275], ["b696c92", 119]];

interface Route { route: string; count: number; run: (agent: http.Agent, n: number) => Promise<Reply> }

/**
 * The routes production served at least a dozen times in the mix window,
 * with their counts there, and landed-open triage, which took 5–40 s there.
 * Health is the probe's. Left out: the session
 * children writes (they need live session rows), and `POST
 * /api/agenda/review`, which needs a caller identity; the session overview
 * read stands for it. `POST /api/requests/check` is refused without
 * `maintenance:shared`.
 */
function swarmRoutes(socketPath: string, fixtures: Fixtures): Route[] {
  const pick = <T>(values: T[], n: number) => values[n % values.length];
  const get = (url: string, agent: http.Agent) => request(socketPath, agent, "GET", url);
  const reads = 6440;
  return [
    { route: "GET /api/ledger/issues/:id", count: reads, run: (agent) => {
      let roll = Math.random() * reads;
      for (const [id, count] of HOT_ISSUES) if ((roll -= count) < 0) return get(`/api/ledger/issues/${id}`, agent);
      return get(`/api/ledger/issues/${pick(fixtures.issues, Math.floor(Math.random() * fixtures.issues.length))}`, agent);
    } },
    { route: "POST /api/notices/collect", count: 4396, run: (agent, n) => request(socketPath, agent, "POST", "/api/notices/collect",
      { provider: "claude", session_id: pick(fixtures.providerSessions, n), event: "step" }) },
    { route: "GET /api/issues/search", count: 529, run: (agent, n) => get(`/api/issues/search?${pick(fixtures.searches, n)}`, agent) },
    { route: "GET /api/instance", count: 362, run: (agent) => get("/api/instance", agent) },
    { route: "GET /api/requests/queue", count: 41, run: (agent) => get("/api/requests/queue", agent) },
    { route: "GET /api/requests/history", count: 36, run: (agent) => get("/api/requests/history", agent) },
    { route: "GET /api/issues", count: 16, run: (agent) => get("/api/issues?repo=mandible&status=open", agent) },
    { route: "POST /api/ledger/issues/:id/comments", count: 16, run: (agent, n) =>
      request(socketPath, agent, "POST", `/api/ledger/issues/${fixtures.commentIssue}/comments`, { body: `daemon-load comment ${n}` }) },
    { route: "GET /api/ledger/landed-open", count: 9, run: (agent) => get("/api/ledger/landed-open?project=mandible", agent) },
    { route: "GET /api/sessions/:id/overview", count: 12, run: (agent, n) => get(`/api/sessions/${pick(fixtures.sessions, n)}/overview`, agent) },
  ];
}

/**
 * Open-loop arrivals: each route's requests start as a Poisson process at
 * its production rate times `scale`, whether or not earlier ones have
 * answered, as independent agents' requests do.
 */
async function swarm(list: Route[], until: number, scale: number) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  const results = new Map(list.map((route) => [route.route, { ms: [] as number[], errors: new Map<string, number>() }]));
  const inFlight = new Set<Promise<void>>();
  const arrivals = list.map(async (route) => {
    const rate = (route.count / MIX_WINDOW_S) * scale;
    let n = 0;
    for (;;) {
      const next = Date.now() + (-Math.log(1 - Math.random()) / rate) * 1000;
      if (next >= until) return;
      await sleep(next - Date.now());
      const pending = route.run(agent, n++).then((reply) => {
        const result = results.get(route.route)!;
        result.ms.push(reply.ms);
        if (reply.error || reply.status >= 400) {
          const key = reply.error ?? `HTTP ${reply.status}`;
          result.errors.set(key, (result.errors.get(key) ?? 0) + 1);
        }
      });
      inFlight.add(pending);
      void pending.then(() => inFlight.delete(pending));
    }
  });
  await Promise.all(arrivals);
  await Promise.all(inFlight);
  agent.destroy();
  return results;
}

// --- daemon log -------------------------------------------------------------

interface LogLine { message?: string; time?: string; [key: string]: unknown }

/**
 * Replayed ingestion is of the run's copies; the rest is of the original
 * transcripts, which reads of linked conversations refresh.
 */
/**
 * Reads the run's daemon log for the window. `rewrittenAt` holds the wall
 * times at which the replay truncated each copy: a source-changed error is
 * `rewritten` when its file was truncated after the file's previous completed
 * ingestion (the worker is serial, so the failed one started after it), and
 * `grew_only` when the file was only appended to.
 */
async function readDaemonLog(file: string, from: number, to: number, root: string, rewrittenAt: Map<string, number[]>) {
  const stalls: LogLine[] = [];
  const counts = () => ({ completions: 0, full: 0, append: 0, blocks: 0, full_blocks: 0 });
  const ingestion = { replayed: counts(), other: counts(), failures: 0, worker_busy_ms: 0,
    failure_records: [] as { time: string; event: string; files: string[]; error: string | null }[] };
  const fulls = new Map<string, { blocks: number; times: number[] }>();
  const routes = new Map<string, number[]>();
  const readWaits: number[] = [];
  const lastCompleted = new Map<string, number>();
  const sourceChanged = { grew_only: 0, rewritten: 0,
    errors: [] as { time: string; file: string; class: "grew_only" | "rewritten"; error: string }[] };
  let aborted = 0;
  const lines = readline.createInterface({ input: fs.createReadStream(file) });
  for await (const text of lines) {
    if (!text.startsWith("{")) continue;
    let line: LogLine;
    try { line = JSON.parse(text) as LogLine; } catch { continue; }
    const time = Date.parse(String(line.time));
    if (line.message === "ingestion_complete") lastCompleted.set(String(line.file), time);
    if (line.message === "ingestion_debounced_error" && /ConversationSourceChangedError/.test(String(line.error)) && time >= from) {
      for (const changed of (line.files as string[] | undefined) ?? []) {
        if (!changed.startsWith(root)) continue;
        const since = lastCompleted.get(changed) ?? 0;
        const kind = (rewrittenAt.get(changed) ?? []).some((at) => at > since && at <= time) ? "rewritten" : "grew_only";
        sourceChanged[kind]++;
        sourceChanged.errors.push({ time: String(line.time), file: path.relative(root, changed), class: kind, error: String(line.error) });
      }
    }
    if (!(time >= from && time <= to)) continue;
    if (line.message === "daemon_event_loop_stall") stalls.push(line);
    else if (line.message === "ledger_read_wait") readWaits.push(Number(line.wait_ms));
    else if (line.message === "ingestion_complete") {
      const totals = String(line.file).startsWith(root) ? ingestion.replayed : ingestion.other;
      totals.completions++;
      ingestion.worker_busy_ms += Number(line.ingest_duration_ms) || 0;
      if (line.ingest_mode === "full" && totals === ingestion.replayed) {
        const entry = fulls.get(String(line.file)) ?? { blocks: 0, times: [] };
        entry.blocks = Math.max(entry.blocks, Number(line.total_blocks) || 0);
        entry.times.push(time);
        fulls.set(String(line.file), entry);
      }
      const blocks = Number(line.blocks) || 0;
      totals.blocks += blocks;
      if (line.ingest_mode === "full") { totals.full++; totals.full_blocks += blocks; } else totals.append++;
    } else if (typeof line.message === "string" && /^(ingestion_|conversation_source_)/.test(line.message) && /fail|error/.test(line.message)) {
      ingestion.failures++;
      const files = [line.file, ...((line.files as string[] | undefined) ?? [])].filter((value): value is string => typeof value === "string");
      ingestion.failure_records.push({ time: String(line.time), event: line.message,
        files: files.map((value) => value.startsWith(root) ? path.relative(root, value) : value), error: line.error === undefined ? null : String(line.error) });
    } else if (line.message === "http_request") {
      if (line.aborted === true) aborted++;
      const key = `${line.method} ${routeShape(String(line.pathname))}`;
      const onLoop = Number(line.on_loop_ms ?? line.duration_ms);
      if (!routes.has(key)) routes.set(key, []);
      routes.get(key)!.push(onLoop);
    }
  }
  const largeFulls = [...fulls].filter(([, entry]) => entry.blocks >= 5000).map(([file, entry]) => ({
    file: path.basename(file), blocks: entry.blocks, fulls: entry.times.length,
    max_gap_s: Math.round(Math.max(0, ...entry.times.slice(1).map((t, i) => t - entry.times[i]), entry.times[0] - from, to - entry.times.at(-1)!) / 100) / 10,
  }));
  const readerWaits = { records: readWaits.length, over_50ms: readWaits.filter((ms) => ms > 50).length,
    max_ms: readWaits.length ? Math.round(Math.max(...readWaits)) : null };
  return { stalls, readerWaits, sourceChanged, aborted, ingestion: { ...ingestion, worker_busy_share: Math.round((ingestion.worker_busy_ms / (to - from)) * 1000) / 1000, large_fulls: largeFulls }, routes };
}

/** Collapses ids in a logged path so one route's requests group together. */
function routeShape(pathname: string): string {
  return pathname.split("/").map((part) => /^[0-9a-f]{7,}$|^[0-9a-f-]{20,}$|^\d+$|^[A-Za-z0-9_-]{20,}$/.test(part) ? ":id" : part).join("/");
}

/**
 * Holders over the stall budget. A stall record names its holders once the
 * daemon attributes them; until then the coarse holders are routes whose
 * logged duration, which includes queueing, reached the budget.
 */
/**
 * A stall record is the daemon's when its main thread used at least the
 * budget in CPU, or one holder spent at least the budget in statements, lock
 * waits or child waits; below both, the thread was waiting to be scheduled.
 */
function classifyStall(stall: LogLine): "daemon" | "host" {
  const budget = EVENT_LOOP_STALL_BUDGET_MS;
  if ((Number(stall.cpu_ms) || 0) >= budget) return "daemon";
  const held = (stall.holders as Record<string, unknown>[] | undefined) ?? [];
  return held.some((holder) => ["sql_ms", "lock_wait_ms", "child_wait_ms"].some((field) => (Number(holder[field]) || 0) >= budget)) ? "daemon" : "host";
}

function holders(stalls: LogLine[], routes: Map<string, number[]>) {
  const named = new Map<string, { windows: number; on_loop_ms: number; max_on_loop_ms: number; sql_ms: number | null; lock_wait_ms: number | null; child_wait_ms: number | null; slowest_sql: unknown }>();
  let stalledMs = 0;
  let unattributedMs = 0;
  for (const stall of stalls) {
    if (!Array.isArray(stall.holders)) continue;
    stalledMs += Number(stall.stalled_ms) || 0;
    unattributedMs += Number(stall.unattributed_ms) || 0;
    for (const holder of stall.holders as Record<string, unknown>[]) {
      const label = String(holder.label);
      const onLoop = Number(holder.on_loop_ms) || 0;
      const lockWait = holder.lock_wait_ms === undefined ? null : Number(holder.lock_wait_ms) || 0;
      const sql = holder.sql_ms === undefined ? null : Number(holder.sql_ms) || 0;
      const childWait = holder.child_wait_ms === undefined ? null : Number(holder.child_wait_ms) || 0;
      const entry = named.get(label) ?? { windows: 0, on_loop_ms: 0, max_on_loop_ms: 0, sql_ms: null, lock_wait_ms: null, child_wait_ms: null, slowest_sql: null };
      if (sql !== null) entry.sql_ms = (entry.sql_ms ?? 0) + sql;
      entry.windows++;
      entry.on_loop_ms += onLoop;
      if (onLoop >= entry.max_on_loop_ms) { entry.max_on_loop_ms = onLoop; entry.slowest_sql = holder.slowest_sql ?? null; }
      if (lockWait !== null) entry.lock_wait_ms = (entry.lock_wait_ms ?? 0) + lockWait;
      if (childWait !== null) entry.child_wait_ms = (entry.child_wait_ms ?? 0) + childWait;
      named.set(label, entry);
    }
  }
  if (stalls.some((stall) => Array.isArray(stall.holders))) {
    return {
      attribution: "stall_record",
      stalled_ms: Math.round(stalledMs),
      unattributed_share: stalledMs > 0 ? Math.round((unattributedMs / stalledMs) * 1000) / 1000 : null,
      holders: [...named].sort((a, b) => b[1].on_loop_ms - a[1].on_loop_ms)
        .map(([label, entry]) => ({ label, over_budget: entry.max_on_loop_ms > EVENT_LOOP_STALL_BUDGET_MS, ...entry, on_loop_ms: Math.round(entry.on_loop_ms),
          sql_ms: entry.sql_ms === null ? null : Math.round(entry.sql_ms),
          lock_wait_ms: entry.lock_wait_ms === null ? null : Math.round(entry.lock_wait_ms),
          child_wait_ms: entry.child_wait_ms === null ? null : Math.round(entry.child_wait_ms) })),
    };
  }
  const over = [...routes].map(([label, ms]) => ({ label, count: ms.filter((value) => value > EVENT_LOOP_STALL_BUDGET_MS).length,
    max_ms: Math.round(Math.max(...ms)) })).filter((entry) => entry.count > 0).sort((a, b) => b.max_ms - a.max_ms);
  return { attribution: "request_duration", over_budget: over };
}

// --- run --------------------------------------------------------------------

async function waitForReady(socketPath: string, child: ChildProcess, stderrLog: string) {
  const agent = new http.Agent({ keepAlive: false });
  const deadline = Date.now() + 180_000;
  try {
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        fail(`daemon exited (${child.exitCode ?? child.signalCode}) before it was ready; see ${stderrLog}`);
      }
      if (fs.existsSync(socketPath)) {
        const reply = await request(socketPath, agent, "GET", "/api/health", undefined, 5_000);
        if (reply.status === 200) {
          const health = JSON.parse(reply.body) as { ready?: boolean; warm?: boolean };
          if (health.ready && health.warm) return;
        }
      }
      await sleep(250);
    }
    fail(`daemon not ready after 180 s; see ${stderrLog}`);
  } finally { agent.destroy(); }
}

function stopDaemon(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const kill = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.once("exit", () => { clearTimeout(kill); resolve(); });
    child.kill("SIGTERM");
  });
}

async function main() {
  const sourceDb = path.resolve(opts.snapshot!);
  const sessions = opts.transcript.map(loadSession);
  const sources = sessions.flatMap((session) => session.sources.map((source) => ({ session, source })));
  const latest = Math.max(...sources.map(({ source }) => source.times.at(-1)!));
  const span = (durationMs / 1000) * speed * 1000;
  const from = opts.from ? Date.parse(opts.from) : latest - span;
  if (!Number.isFinite(from)) fail(`--from is not a time: ${opts.from}`);

  const parent = path.join(getMandibleCacheDir(), "daemon-load");
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(parent, "run-")));
  const home = path.join(root, "home");
  const dbCopy = path.join(root, "mandible.db");
  const socketPath = path.join(root, "api.sock");
  const stderrLog = path.join(root, "stderr.log");
  const revision = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 10_000 }).stdout.trim();
  let daemon: ChildProcess | null = null;
  let replay: Replay | null = null;
  let probe: ChildProcess | null = null;
  const cleanup = async () => {
    probe?.kill();
    if (daemon) await stopDaemon(daemon);
    replay?.close();
    replay?.state.close();
    if (!opts.keep) fs.rmSync(root, { recursive: true, force: true });
  };
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.once(signal, () => { void cleanup().then(() => process.exit(code)); });
  }

  try {
    log(`run directory ${root}`);
    // The run holds a ledger copy and a structure cache the size of
    // production's; it must leave the free-space floor for the daemon that
    // shares the volume.
    const needBytes = sqliteFamilyBytes(resolveLedgerDbPath())
      + sqliteFamilyBytes(conversationStructureCachePath(resolveLedgerDbPath(), process.env.MANDIBLE_CONVERSATION_STRUCTURE_DB));
    const space = volumeSpace(root);
    if (!fitsFreeSpace(space, needBytes, RUN_FREE_FLOOR_BYTES)) {
      throw new Error(`insufficient free space: ${gib(space.availableBytes)} GiB available (${gib(space.rawAvailableBytes)} GiB not yet purged), the run needs ${gib(needBytes)} GiB plus a ${gib(RUN_FREE_FLOOR_BYTES)} GiB floor`);
    }
    let started = performance.now();
    await copySnapshot(sourceDb, dbCopy);
    sanitizePreviewDatabase(dbCopy);
    // Without the structure cache every read of a linked conversation would
    // rebuild it from its transcript. The preview floor (5% of the volume)
    // is meant for long-lived previews; this run is removed when it ends.
    await seedProjectedConversationStructureCache({
      sourceCache: conversationStructureCachePath(resolveLedgerDbPath(), process.env.MANDIBLE_CONVERSATION_STRUCTURE_DB),
      targetCache: path.join(root, "conversations", "structure.db"),
      projectedDb: dbCopy,
      floorBytes: RUN_FREE_FLOOR_BYTES,
    });
    seedPreviewUserPreferences({ previewRoot: root });
    fs.mkdirSync(path.join(root, "artifacts"), { recursive: true });
    const fixtures = readFixtures(dbCopy);
    log(`ledger copy ready in ${Math.round(performance.now() - started)} ms`);

    const projects = path.join(home, ".claude", "projects");
    for (const session of sessions) {
      for (const { relative, bytes } of session.statics) {
        const target = path.join(projects, session.key, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
      }
    }
    replay = new Replay(sources.map(({ session, source }) => ({ source, target: path.join(projects, session.key, source.relative) })), socketPath, new IngestState(dbCopy));
    const seeded = replay.seed(from);

    // A test-role instance on the copy: the effects the swarm and the
    // ingestion nudges need, and none of the main instance's background
    // maintenance or host effects. HOME is private, so every default path the
    // daemon derives (state, cache, Claude projects) is inside the run.
    const port = await freePort();
    const env = {
      ...sanitizedLauncherEnv(),
      ...previewInstanceEnv({ port, dbCopy, sourceDb, pidFile: path.join(root, "mandible.pid"), generation: revision, socket: socketPath }),
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      CODEX_HOME: path.join(home, ".codex"),
      MANDIBLE_HOME: path.join(home, ".mandible"),
      MANDIBLE_CLIENT_AUTH_DIR: path.join(root, "client-auth"),
      MANDIBLE_INSTANCE_ROLE: "test",
      MANDIBLE_ALLOWED_EFFECTS: JSON.stringify(["ledger:read", "ledger:write", "files:preview", "preferences:instance", "request:protected", "delivery:background"]),
    };
    fs.mkdirSync(home, { recursive: true });
    const stderrFd = fs.openSync(stderrLog, "a");
    const stdoutFd = fs.openSync(path.join(root, "stdout.log"), "a");
    started = performance.now();
    daemon = spawn(bunRuntime(REPO_ROOT), ["src/index.ts"], { cwd: REPO_ROOT, env, stdio: ["ignore", stdoutFd, stderrFd] });
    fs.closeSync(stderrFd);
    fs.closeSync(stdoutFd);
    await waitForReady(socketPath, daemon, stderrLog);
    log(`daemon ready in ${Math.round(performance.now() - started)} ms`);

    // The replay starts from ingested copies, as production had ingested
    // everything written before the window.
    started = performance.now();
    for (const file of replay.files) if (seeded.includes(file.target)) file.dirty = true;
    await replay.drain();
    const warmup = { files: seeded.length, ms: Math.round(performance.now() - started), nudges: Object.fromEntries(replay.nudges) };
    replay.nudges.clear();
    log(`ingested ${seeded.length} seeded copies in ${warmup.ms} ms`);

    let evicted: { files: number; bytes: number } | null = null;
    if (opts.evict) {
      evicted = { files: 0, bytes: 0 };
      for (const file of [dbCopy, `${dbCopy}-wal`]) {
        if (!fs.existsSync(file)) continue;
        const result = evictFileCache(file);
        if (!result.ok) throw result.error;
        evicted.files++;
        evicted.bytes += result.bytes;
      }
      log(`evicted ${evicted.bytes} bytes of the ledger copy from the file cache`);
    }

    const probeOut = path.join(root, "probe.jsonl");
    const probeFd = fs.openSync(probeOut, "w");
    probe = spawn(process.execPath, [path.join(SCRIPT_ROOT, "scripts", "daemon-stall-probe.mjs"), "--socket", socketPath,
      "--interval-ms", String(probeIntervalMs), "--threshold-ms", String(EVENT_LOOP_STALL_BUDGET_MS), "--timeout-ms", "600000",
      "--duration", String(durationMs / 1000), "--json"], { stdio: ["ignore", probeFd, "ignore"] });
    fs.closeSync(probeFd);
    const probeDone = new Promise<void>((resolve) => probe!.once("exit", () => resolve()));

    const windowStart = Date.now();
    const loadAtStart = os.loadavg()[0];
    const until = windowStart + durationMs;
    const swarmDone = swarm(swarmRoutes(socketPath, fixtures), until, rateScale);
    const replayDone = (async () => {
      while (Date.now() < until) {
        const now = Date.now();
        replay!.advance(from + (now - windowStart) * speed, now);
        await sleep(50);
      }
    })();
    const [routes] = await Promise.all([swarmDone, replayDone, probeDone]);
    const windowEnd = Date.now();
    const loadAtEnd = os.loadavg()[0];
    const sessionState = replay.files.filter((file) => !file.source.relative.includes(path.sep)).map((file) => ({
      file: path.basename(file.target), rewrites: file.rewrites, held: file.holdUntilNudged, queued: file.queuedAt !== null,
      dirty: file.dirty, in_flight: file.inFlight, written: file.written, caught_up: replay!.state.caughtUp(file.target, file.written) }));
    log("measured window done; waiting for ingestion to settle");
    await replay.drain();

    const probeLines = fs.readFileSync(probeOut, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const summary = probeLines.find((line) => line.summary)?.summary ?? null;
    const healthWaits = probeLines.filter((line) => !line.summary).map((line) => ({ start: line.start, ms: line.ms, ...(line.error ? { error: line.error } : {}) }));
    const daemonLog = await readDaemonLog(stderrLog, windowStart, windowEnd, root,
      new Map(replay.files.map((file) => [file.target, file.rewrittenAt])));

    const cpus = os.availableParallelism();
    const contended = loadAtStart > cpus || loadAtEnd > cpus;
    const routeSummary = Object.fromEntries([...routes].map(([route, result]) => [route, { count: result.ms.length,
      p50_ms: percentile(result.ms, 0.5), p99_ms: percentile(result.ms, 0.99), max_ms: percentile(result.ms, 1),
      errors: Object.fromEntries(result.errors) }]));
    const stallRecords = daemonLog.stalls.map(({ level: _level, message: _message, event: _event, ...rest }) => ({ ...rest, cause: classifyStall(rest as LogLine) }));
    const daemonStalls = stallRecords.filter((stall) => stall.cause === "daemon").length;
    const clientErrors = Object.values(routeSummary).reduce((sum, route) => sum + Object.values(route.errors).reduce((a, b) => a + b, 0), 0);
    const p99Under = (route: string, limit: number) => { const p99 = routeSummary[route]?.p99_ms; return p99 === null || p99 === undefined ? null : p99 < limit; };
    const timing = {
      health_max_under_250ms: summary ? summary.max_ms < EVENT_LOOP_STALL_BUDGET_MS : null,
      health_p99_under_100ms: summary ? summary.p99_ms < 100 : null,
      issue_search_p99_under_100ms: p99Under("GET /api/issues/search", 100),
      issue_report_p99_under_100ms: p99Under("GET /api/ledger/issues/:id", 100),
      requests_queue_p99_under_100ms: p99Under("GET /api/requests/queue", 100),
      session_overview_max_under_2s: routeSummary["GET /api/sessions/:id/overview"]?.max_ms == null ? null : routeSummary["GET /api/sessions/:id/overview"].max_ms! < 2000,
    };
    const always = {
      no_daemon_stalls: daemonStalls === 0,
      no_reader_wait_over_50ms: daemonLog.readerWaits.over_50ms === 0,
      no_ingest_nudge_500s: (replay.nudges.get("HTTP 500") ?? 0) === 0,
      no_grew_only_source_changes: daemonLog.sourceChanged.grew_only === 0,
      no_failed_or_aborted_requests: clientErrors === 0 && daemonLog.aborted === 0,
    };
    const judged = { ...always, ...(contended ? {} : timing) };
    const verdict = {
      pass: Object.values(judged).every((value) => value !== false),
      contended,
      load_1m: { start: Math.round(loadAtStart * 10) / 10, end: Math.round(loadAtEnd * 10) / 10, cpus },
      daemon_stalls: daemonStalls,
      host_stalls: stallRecords.length - daemonStalls,
      criteria: always,
      timing: { judged: !contended, ...timing },
      source_changed: daemonLog.sourceChanged,
      client_errors: clientErrors,
      aborted_requests: daemonLog.aborted,
    };
    const report = {
      schema: "mandible-daemon-load@1",
      revision,
      verdict,
      window: { start: new Date(windowStart).toISOString(), end: new Date(windowEnd).toISOString(), duration_s: (windowEnd - windowStart) / 1000 },
      replay: {
        from: new Date(from).toISOString(), to: new Date(from + (windowEnd - windowStart) * speed).toISOString(), speed,
        rewrite_main_s: rewriteMainMs / 1000, rewrite_subagent_s: rewriteSubagentMs / 1000, files: replay.files.length, lines_written: replay.linesWritten, rewrites: replay.rewrites,
        nudges: Object.fromEntries(replay.nudges), nudge_errors: replay.nudgeErrors, warmup, sessions: sessionState,
      },
      ingestion: daemonLog.ingestion,
      health: summary && { requests: summary.requests, p50_ms: summary.p50_ms, p99_ms: summary.p99_ms, max_ms: summary.max_ms,
        over_budget: healthWaits.length, over_10s: healthWaits.filter((wait) => wait.ms > 10_000).length,
        worst: [...healthWaits].sort((a, b) => b.ms - a.ms).slice(0, 10) },
      routes: routeSummary,
      rate_scale: rateScale,
      evicted,
      reader_waits: daemonLog.readerWaits,
      stalls: stallRecords,
      holders: holders(daemonLog.stalls, daemonLog.routes),
      ...(opts.keep ? { run_directory: root } : {}),
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await cleanup();
  }
}

await main();
