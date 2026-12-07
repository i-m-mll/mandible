import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import SqliteDatabase, { type SqliteStatement } from "../sqlite.js";
import { maskActiveCredentialsInText, maskUnverifiedCandidates } from "../credential-leak-scan.js";
import type { Db } from "../db.js";
import type { Logger } from "../types.js";
import { ConversationSourceReader } from "./source-reader.js";
import { cacheRootedLedgerDir } from "./structure-cache-path.js";
import { getConversationStructureCache } from "./structure-cache.js";
import { readConversationSourceReadiness, type ConversationSourceReadiness } from "./source-readiness.js";
import { CURRENT_CONVERSATION_SOURCE_EPOCHS } from "./source-types.js";

/**
 * A disposable, contentless FTS5 index of conversation titles and
 * user/assistant/plan prose, in masked form. It stores no bodies: a hit names
 * a conversation, the source version it was indexed from, and block positions,
 * and callers read snippets from the source transcript.
 *
 * The ingestion worker is the only writer. Each file belongs to one redaction
 * epoch; a new epoch is indexed into a new file and older files are removed.
 */
export const PROSE_INDEX_VERSION = 1;
export const PROSE_BLOCK_TYPES: readonly string[] = Object.freeze(["user_message", "assistant_message", "plan"]);

/** The trigram search cache the index replaced; any copy left beside the index is removed. */
const RETIRED_SEARCH_CACHE = /^search-cache\.db(-wal|-shm|\.writer-lock(-journal)?)?$/;
const APPLICATION_ID = 0x4d435049; // MCPI: Mandible conversation prose index
/** A rowid is `seq * 2^24 + slot`; slot 0 is the title and slot `p + 1` is block position `p`. */
const SLOTS_PER_CONVERSATION = 2 ** 24;
/** Text written per index transaction during a rebuild; about 20 ms of FTS5 work. */
const WRITE_CHUNK_BYTES = 256 * 1024;
const QUERY_TURN_MS = 8;
const POSITIONS_PER_HIT = 3;
const BACKFILL_IDLE_MS = 30_000;
/** Per-conversation term coverage is a 31-bit mask. */
const MAX_QUERY_TERMS = 31;

export interface ProseBlock {
  position: number;
  type: string;
  content: string;
}

export function conversationRedactionEpoch(db: Db): string {
  const rows = db.prepare("SELECT id, status, fingerprint, revoked_at FROM user_credentials WHERE type = 'api_token' ORDER BY id").all();
  return `credentials:${createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 24)}`;
}

/**
 * The path prefix of the index files: an explicit `MANDIBLE_CONVERSATION_CACHE_DIR`
 * (previews) names their directory, the production ledger keeps them under the
 * cache root, and any other ledger keeps them beside itself so two ledgers never
 * share a file.
 */
export function proseIndexPrefix(ledger: Db): string {
  const override = process.env.MANDIBLE_CONVERSATION_CACHE_DIR?.trim();
  if (override) return path.join(path.resolve(override), "prose-index");
  const ledgerPath = typeof ledger.name === "string" && ledger.name !== ":memory:" ? path.resolve(ledger.name) : null;
  if (!ledgerPath) throw new Error("the prose index of an in-memory ledger needs MANDIBLE_CONVERSATION_CACHE_DIR");
  return ledgerProseIndexPrefix(ledgerPath);
}

/** The prefix a ledger file's own index files use when no override applies. */
export function ledgerProseIndexPrefix(ledgerPath: string): string {
  const cacheDir = cacheRootedLedgerDir(ledgerPath);
  return cacheDir ? path.join(cacheDir, "prose-index") : `${ledgerPath}.prose-index`;
}

/** The index database files under `prefix`, one per redaction epoch; WAL and shared-memory files excluded. */
export function proseIndexFiles(prefix: string): string[] {
  const directory = path.dirname(prefix);
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => isIndexFileOf(prefix, name) && name.endsWith(".db")).map(name => path.join(directory, name));
}

export function proseIndexPath(prefix: string, epoch: string): string {
  const digest = epoch.slice(epoch.indexOf(":") + 1);
  if (!/^[0-9a-f]+$/.test(digest)) throw new Error(`unexpected redaction epoch ${epoch}`);
  return `${prefix}.v${PROSE_INDEX_VERSION}.${digest}.db`;
}

function isIndexFileOf(prefix: string, name: string): boolean {
  const base = path.basename(prefix);
  return name.startsWith(`${base}.v`) && /^\.v\d+\.[0-9a-f]+\.db(-wal|-shm)?$/.test(name.slice(base.length));
}

/** Masked exactly as source-backed reads mask it. */
function maskedProse(ledger: Db, text: string | null | undefined): string {
  return maskUnverifiedCandidates(maskActiveCredentialsInText(ledger, text).text).text;
}

function titleHash(title: string): string {
  return createHash("sha256").update(title).digest("hex").slice(0, 16);
}

function rowidOf(seq: number, slot: number): number {
  return seq * SLOTS_PER_CONVERSATION + slot;
}

interface IndexedRow {
  seq: number;
  conversation_id: string;
  /** `null` while a rebuild is between transactions. */
  source_version_id: string | null;
  title_hash: string | null;
  block_rows: number;
}

interface EligibleConversation {
  conversationId: string;
  sourceVersionId: string;
  blockCount: number;
  title: string;
}

/** Conversations with a current source version, newest first; the source is the one `resolveConversation` picks. */
function eligibleConversations(ledger: Db): EligibleConversation[] {
  const rows = ledger.prepare(`
    SELECT cs.conversation_id, cs.current_version_id, c.title, c.block_count
      FROM conversation_sources cs JOIN conversations c ON c.id = cs.conversation_id
     ORDER BY COALESCE(c.ended_at, c.started_at, c.updated_at) DESC, cs.conversation_id, cs.updated_at DESC, cs.id
  `).all() as Array<{ conversation_id: string; current_version_id: string | null; title: string | null; block_count: number }>;
  const seen = new Set<string>();
  const eligible: EligibleConversation[] = [];
  for (const row of rows) {
    if (seen.has(row.conversation_id)) continue;
    seen.add(row.conversation_id);
    if (row.current_version_id) {
      eligible.push({ conversationId: row.conversation_id, sourceVersionId: row.current_version_id, blockCount: row.block_count, title: row.title ?? "" });
    }
  }
  return eligible;
}

export interface ProseIndexCoverage {
  eligible: number;
  /** Indexed at the conversation's current source version. */
  indexed: number;
  /**
   * Missing either part of its derived state: prose not indexed at the current
   * source version, or no ready structure generation. The backfill prepares and
   * indexes them; one whose source is unavailable or whose repair failed stays
   * here and is retried on a later pass.
   */
  unindexed: number;
}

/** The ledger side of coverage only: each conversation's current source version. */
function currentVersions(ledger: Db): Map<string, string> {
  const rows = ledger.prepare("SELECT conversation_id, current_version_id, updated_at, id FROM conversation_sources")
    .all() as Array<{ conversation_id: string; current_version_id: string | null; updated_at: number; id: string }>;
  const chosen = new Map<string, { current_version_id: string | null; updated_at: number; id: string }>();
  for (const row of rows) {
    const held = chosen.get(row.conversation_id);
    if (!held || row.updated_at > held.updated_at || (row.updated_at === held.updated_at && row.id < held.id)) chosen.set(row.conversation_id, row);
  }
  const versions = new Map<string, string>();
  for (const [conversationId, row] of chosen) if (row.current_version_id) versions.set(conversationId, row.current_version_id);
  return versions;
}

function countCoverage(
  versions: ReadonlyMap<string, string>,
  indexed: ReadonlyMap<string, IndexedRow>,
  structureUnready: ReadonlySet<string>,
): ProseIndexCoverage {
  let current = 0;
  for (const [conversationId, versionId] of versions) {
    if (indexed.get(conversationId)?.source_version_id === versionId && !structureUnready.has(conversationId)) current += 1;
  }
  return { eligible: versions.size, indexed: current, unindexed: versions.size - current };
}

function readIndexedRows(index: SqliteDatabase): Map<string, IndexedRow> {
  const rows = index.prepare("SELECT seq, conversation_id, source_version_id, title_hash, block_rows FROM conversations").all() as IndexedRow[];
  return new Map(rows.map(row => [row.conversation_id, row]));
}

function readStructureUnready(index: SqliteDatabase): Set<string> {
  return new Set((index.prepare("SELECT conversation_id FROM structure_unready").all() as Array<{ conversation_id: string }>)
    .map(row => row.conversation_id));
}

function openIndexFile(file: string): SqliteDatabase {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const index = new SqliteDatabase(file);
  try {
    index.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
    const applicationId = index.pragma("application_id", { simple: true }) as number;
    const userVersion = index.pragma("user_version", { simple: true }) as number;
    if (applicationId === APPLICATION_ID && userVersion === PROSE_INDEX_VERSION) return index;
    if (applicationId !== 0 || userVersion !== 0) throw new Error(`${file} is not a prose index v${PROSE_INDEX_VERSION}`);
    index.transaction(() => {
      index.exec(`
        CREATE TABLE conversations (
          seq INTEGER PRIMARY KEY,
          conversation_id TEXT NOT NULL UNIQUE,
          source_version_id TEXT,
          title_hash TEXT,
          block_rows INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE structure_unready (conversation_id TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE VIRTUAL TABLE prose USING fts5(
          body, title, content = '', contentless_delete = 1, detail = full, tokenize = 'unicode61'
        );
        INSERT INTO prose(prose, rank) VALUES ('rank', 'bm25(1.0, 4.0)');
        PRAGMA application_id = ${APPLICATION_ID};
        PRAGMA user_version = ${PROSE_INDEX_VERSION};
      `);
    }).immediate();
    return index;
  } catch (error) {
    index.close();
    throw error;
  }
}

class IndexHandle {
  readonly insertRow: SqliteStatement;
  readonly deleteRange: SqliteStatement;
  readonly deleteRow: SqliteStatement;
  readonly upsertConversation: SqliteStatement;
  readonly select: SqliteStatement;
  readonly clearRows: SqliteStatement;
  readonly markUnready: SqliteStatement;
  readonly markReady: SqliteStatement;
  readonly countRow: SqliteStatement;

  constructor(readonly epoch: string, readonly file: string, readonly db: SqliteDatabase) {
    this.insertRow = db.prepare("INSERT INTO prose(rowid, body, title) VALUES (?, ?, ?)");
    this.markUnready = db.prepare("INSERT OR IGNORE INTO structure_unready (conversation_id) VALUES (?)");
    this.markReady = db.prepare("DELETE FROM structure_unready WHERE conversation_id = ?");
    this.clearRows = db.prepare("UPDATE conversations SET block_rows = 0 WHERE seq = ?");
    this.countRow = db.prepare("UPDATE conversations SET block_rows = block_rows + 1 WHERE seq = ?");
    this.deleteRange = db.prepare("DELETE FROM prose WHERE rowid >= ? AND rowid < ?");
    this.deleteRow = db.prepare("DELETE FROM prose WHERE rowid = ?");
    this.upsertConversation = db.prepare(`
      INSERT INTO conversations (conversation_id, source_version_id, title_hash) VALUES (?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET source_version_id = excluded.source_version_id,
        title_hash = excluded.title_hash
      RETURNING seq
    `);
    this.select = db.prepare("SELECT seq, conversation_id, source_version_id, title_hash, block_rows FROM conversations WHERE conversation_id = ?");
  }

  row(conversationId: string): IndexedRow | undefined {
    return this.select.get(conversationId) as IndexedRow | undefined;
  }

  clear(seq: number): void {
    this.deleteRange.run(rowidOf(seq, 0), rowidOf(seq + 1, 0));
    this.clearRows.run(seq);
  }

  writeTitle(seq: number, title: string): void {
    this.deleteRow.run(rowidOf(seq, 0));
    if (title) this.insertRow.run(rowidOf(seq, 0), null, title);
  }

  writeBlock(seq: number, block: ProseBlock): void {
    if (block.position + 1 >= SLOTS_PER_CONVERSATION) throw new Error(`block position ${block.position} exceeds the prose index slot space`);
    if (!block.content) return;
    this.insertRow.run(rowidOf(seq, block.position + 1), block.content, null);
    this.countRow.run(seq);
  }

  close(): void {
    this.db.close();
  }
}

export interface ProseIndexPublication {
  conversationId: string;
  /** The conversation's current source version before this publication. */
  previousVersionId: string | null;
  versionId: string;
  /** `append` adds blocks to the previous version; `replace` publishes the version's blocks from position 0. */
  mode: "append" | "replace";
  title: string | null;
  blocks: ReadonlyArray<{ position: number; type: string; content: string }>;
}

export interface ProseIndexBackfillPass {
  epoch: string;
  coverage: ProseIndexCoverage;
  /** Structure generations repaired this pass. */
  prepared: number;
  indexed: number;
  /** Left incomplete this pass: source unavailable, repair failed, a source change, or a superseding publication. */
  deferred: number;
  retitled: number;
  removed: number;
  elapsedMs: number;
}

type RebuildOutcome = "indexed" | "deferred" | "superseded";

/**
 * The single writer. `recordPublication` runs synchronously after each
 * ingestion publish; `run` backfills everything else newest-first.
 */
export type PrepareConversation = (conversationId: string) => Promise<ConversationSourceReadiness>;

export class ProseIndexWriter {
  private handle: IndexHandle | null = null;
  private readonly reader: ConversationSourceReader;
  /** Conversations a rebuild is writing; a publication for one of them supersedes the rebuild. */
  private readonly rebuilding = new Map<string, { superseded: boolean }>();

  private readonly prefix: string;
  private readonly prepare: PrepareConversation;

  /**
   * `prepare` makes a conversation's structure generation ready, repairing it
   * if needed, and reports the resulting readiness. Without one the writer
   * only reads readiness, so it indexes conversations that are already ready.
   */
  constructor(private readonly ledger: Db, options: { prefix?: string; prepare?: PrepareConversation } = {}) {
    this.reader = new ConversationSourceReader(ledger);
    this.prefix = options.prefix ?? proseIndexPrefix(ledger);
    this.prepare = options.prepare ?? (async conversationId => readConversationSourceReadiness(ledger, conversationId));
  }

  private open(): IndexHandle {
    const epoch = conversationRedactionEpoch(this.ledger);
    if (this.handle?.epoch === epoch) return this.handle;
    this.handle?.close();
    this.handle = null;
    const file = proseIndexPath(this.prefix, epoch);
    this.handle = new IndexHandle(epoch, file, openIndexFile(file));
    this.removeOtherFiles(file);
    return this.handle;
  }

  private removeOtherFiles(current: string): void {
    const directory = path.dirname(current);
    const keep = new Set([current, `${current}-wal`, `${current}-shm`].map(file => path.basename(file)));
    for (const name of fs.readdirSync(directory)) {
      if ((isIndexFileOf(this.prefix, name) && !keep.has(name)) || RETIRED_SEARCH_CACHE.test(name)) fs.rmSync(path.join(directory, name), { force: true });
    }
  }

  recordPublication(publication: ProseIndexPublication): void {
    const rebuild = this.rebuilding.get(publication.conversationId);
    if (rebuild) rebuild.superseded = true;
    const handle = this.open();
    const title = maskedProse(this.ledger, publication.title);
    const hash = titleHash(publication.title ?? "");
    const blocks = publication.blocks
      .filter(block => PROSE_BLOCK_TYPES.includes(block.type))
      .map(block => ({ position: block.position, type: block.type, content: maskedProse(this.ledger, block.content) }));
    handle.db.transaction(() => {
      handle.markReady.run(publication.conversationId);
      const row = handle.row(publication.conversationId);
      if (publication.mode === "append") {
        if (!row || row.source_version_id === null || row.source_version_id !== publication.previousVersionId) return;
        if (row.title_hash !== hash) handle.writeTitle(row.seq, title);
        for (const block of blocks) handle.writeBlock(row.seq, block);
        handle.upsertConversation.get(publication.conversationId, publication.versionId, hash);
        return;
      }
      const { seq } = handle.upsertConversation.get(publication.conversationId, publication.versionId, hash) as { seq: number };
      if (row) handle.clear(seq);
      handle.writeTitle(seq, title);
      for (const block of blocks) handle.writeBlock(seq, block);
    }).immediate();
  }

  /**
   * One newest-first pass over every eligible conversation whose derived state
   * is incomplete: no ready structure generation, or prose not indexed at its
   * current source version. Each is prepared, then indexed, one at a time.
   */
  async backfill(options: { signal?: AbortSignal; cooperate?: () => Promise<void> } = {}): Promise<ProseIndexBackfillPass> {
    const started = performance.now();
    const cooperate = options.cooperate ?? (() => new Promise<void>(resolve => setImmediate(resolve)));
    const handle = this.open();
    const structure = getConversationStructureCache(this.ledger);
    const eligible = eligibleConversations(this.ledger);
    const indexed = readIndexedRows(handle.db);
    const live = new Set<string>();
    const work: EligibleConversation[] = [];
    const unready: string[] = [];
    const retitle: EligibleConversation[] = [];
    let turn = performance.now();
    for (const conversation of eligible) {
      live.add(conversation.conversationId);
      const row = indexed.get(conversation.conversationId);
      const proseCurrent = row?.source_version_id === conversation.sourceVersionId;
      const structureReady = structure.hasCompleteConversation(conversation.conversationId, conversation.sourceVersionId,
        conversation.blockCount, CURRENT_CONVERSATION_SOURCE_EPOCHS);
      if (!structureReady) unready.push(conversation.conversationId);
      if (!proseCurrent || !structureReady) work.push(conversation);
      else if (row.title_hash !== titleHash(conversation.title)) retitle.push(conversation);
      if (performance.now() - turn >= QUERY_TURN_MS) { await cooperate(); turn = performance.now(); }
    }
    const orphans = [...indexed.values()].filter(row => !live.has(row.conversation_id)).map(row => row.seq);
    const pass: ProseIndexBackfillPass = {
      epoch: handle.epoch, coverage: { eligible: eligible.length, indexed: eligible.length - work.length, unindexed: work.length },
      prepared: 0, indexed: 0, deferred: 0, retitled: retitle.length, removed: orphans.length, elapsedMs: 0,
    };
    handle.db.transaction(() => {
      handle.db.exec("DELETE FROM structure_unready");
      for (const conversationId of unready) handle.markUnready.run(conversationId);
      for (const seq of orphans) {
        handle.clear(seq);
        handle.db.prepare("DELETE FROM conversations WHERE seq = ?").run(seq);
      }
      for (const conversation of retitle) {
        const row = indexed.get(conversation.conversationId)!;
        handle.writeTitle(row.seq, maskedProse(this.ledger, conversation.title));
        handle.upsertConversation.get(conversation.conversationId, row.source_version_id, titleHash(conversation.title));
      }
    }).immediate();
    for (const conversation of work) {
      if (options.signal?.aborted || this.handle !== handle) break;
      const outcome = await this.complete(handle, conversation, cooperate, options.signal);
      if (outcome === "deferred" || outcome === "superseded") pass.deferred += 1;
      else {
        if (outcome.prepared) pass.prepared += 1;
        if (outcome.indexed) pass.indexed += 1;
      }
      await cooperate();
    }
    pass.elapsedMs = Math.round(performance.now() - started);
    return pass;
  }

  /** Prepares the conversation's structure, then indexes its prose if the index lacks the ready version. */
  private async complete(
    handle: IndexHandle,
    conversation: EligibleConversation,
    cooperate: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<"deferred" | "superseded" | { prepared: boolean; indexed: boolean }> {
    const before = readConversationSourceReadiness(this.ledger, conversation.conversationId);
    const readiness = before.status === "repair_needed" ? await this.prepare(conversation.conversationId) : before;
    if (this.handle !== handle) return "superseded";
    if (readiness.status !== "ready" || !readiness.sourceVersionId) {
      handle.markUnready.run(conversation.conversationId);
      return "deferred";
    }
    handle.markReady.run(conversation.conversationId);
    const prepared = before.status !== "ready";
    if (handle.row(conversation.conversationId)?.source_version_id === readiness.sourceVersionId) return { prepared, indexed: false };
    const outcome = await this.rebuild(handle, { ...conversation, sourceVersionId: readiness.sourceVersionId }, cooperate, signal);
    if (outcome !== "indexed") return outcome;
    return { prepared, indexed: true };
  }

  /**
   * The conversation's prose at its current source version, or `null` while the
   * source or its structure generation is not ready; such a conversation stays
   * unindexed and is retried on a later pass.
   */
  private async readProse(conversation: EligibleConversation, signal?: AbortSignal): Promise<ProseBlock[] | null> {
    const blocks: ProseBlock[] = [];
    const read = await this.reader.scanBlocks(conversation.conversationId, block => {
      blocks.push({ position: block.position, type: block.type, content: block.content });
    }, { types: PROSE_BLOCK_TYPES, expectedSourceVersionId: conversation.sourceVersionId, pageSize: 100, signal });
    return read.status === "source" ? blocks : null;
  }

  private async rebuild(
    handle: IndexHandle,
    conversation: EligibleConversation,
    cooperate: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<RebuildOutcome> {
    const token = { superseded: false };
    this.rebuilding.set(conversation.conversationId, token);
    try {
      const blocks = await this.readProse(conversation, signal);
      if (token.superseded || this.handle !== handle) return "superseded";
      if (!blocks) return "deferred";
      const title = maskedProse(this.ledger, conversation.title);
      let next = 0;
      let seq = 0;
      while (next < blocks.length || seq === 0) {
        handle.db.transaction(() => {
          if (seq === 0) {
            seq = (handle.upsertConversation.get(conversation.conversationId, null, null) as { seq: number }).seq;
            handle.clear(seq);
            handle.writeTitle(seq, title);
          }
          let bytes = 0;
          while (next < blocks.length && bytes < WRITE_CHUNK_BYTES) {
            handle.writeBlock(seq, blocks[next]);
            bytes += blocks[next].content.length;
            next += 1;
          }
          if (next === blocks.length) {
            handle.upsertConversation.get(conversation.conversationId, conversation.sourceVersionId, titleHash(conversation.title));
          }
        }).immediate();
        if (next === blocks.length) break;
        await cooperate();
        if (token.superseded || this.handle !== handle) return "superseded";
      }
      return "indexed";
    } finally {
      if (this.rebuilding.get(conversation.conversationId) === token) this.rebuilding.delete(conversation.conversationId);
    }
  }

  /** Backfills until stopped; idles between passes that found nothing to do. */
  async run(options: { signal: AbortSignal; log: Logger; idleMs?: number }): Promise<void> {
    const idleMs = options.idleMs ?? BACKFILL_IDLE_MS;
    while (!options.signal.aborted) {
      let pass: ProseIndexBackfillPass;
      try {
        pass = await this.backfill({ signal: options.signal });
      } catch (error) {
        options.log("warn", "prose_index_backfill_failed", { error: String(error) });
        await sleep(idleMs, options.signal);
        continue;
      }
      const worked = pass.prepared + pass.indexed + pass.retitled + pass.removed;
      if (worked > 0) {
        options.log("info", "prose_index_backfill_pass", {
          epoch: pass.epoch, prepared: pass.prepared, indexed: pass.indexed, deferred: pass.deferred,
          retitled: pass.retitled, removed: pass.removed, elapsed_ms: pass.elapsedMs,
          remaining: pass.coverage.unindexed - pass.prepared - pass.indexed, eligible: pass.coverage.eligible,
        });
      }
      if (pass.deferred === 0 || worked === 0) await sleep(idleMs, options.signal);
    }
  }

  close(): void {
    this.handle?.close();
    this.handle = null;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

export interface ProseQuery {
  /** Each whitespace-separated word matches independently; a double-quoted segment matches as a phrase. */
  text: string;
  limit: number;
  /** Applied before `limit`, so callers can filter on ledger fields without losing ranked hits. */
  accept?: (conversationId: string) => boolean;
  signal?: AbortSignal;
}

export interface ProseHit {
  conversationId: string;
  /** The source version the hit was indexed from; it may be older than the current one. */
  sourceVersionId: string | null;
  /** Sum over query terms of the conversation's best BM25 rank for that term; lower is better. */
  score: number;
  matchedTerms: number;
  titleMatched: boolean;
  /** Matching block positions, best first. */
  positions: number[];
}

export interface ProseSearchResult {
  /** Most matched terms first, then by score. */
  hits: ProseHit[];
  /** The query's distinct terms; a hit with `matchedTerms` equal to it matched every one. */
  terms: number;
  /** Accepted conversations with at least one match. */
  matchedConversations: number;
  coverage: ProseIndexCoverage;
}

/** The query's words and quoted phrases, lowercased and distinct, in query order. */
export function proseQueryNeedles(text: string): string[] {
  const needles: string[] = [];
  for (const match of text.matchAll(/"([^"]*)"?|(\S+)/g)) {
    const needle = (match[1] ?? match[2]).trim().replace(/\s+/g, " ").toLowerCase();
    if (needle && !needles.includes(needle)) needles.push(needle);
  }
  return needles.slice(0, MAX_QUERY_TERMS);
}

/** FTS5 strings for each needle: a quoted string is a phrase of its tokens. */
export function proseQueryTerms(text: string): string[] {
  return proseQueryNeedles(text).map(needle => `"${needle.replaceAll('"', '""')}"`);
}

interface IndexState {
  bySeq: Map<number, IndexedRow>;
  /** Rows in the index: one title per conversation plus its block rows. */
  documents: number;
  coverage: ProseIndexCoverage;
}

interface Accumulator {
  seq: number;
  best: Float64Array;
  matched: number;
  titleMatched: boolean;
  positions: Array<{ position: number; rank: number }>;
}

/**
 * Read side. It opens the file of the ledger's current redaction epoch
 * read-only; if the writer has not created it yet, every eligible
 * conversation counts as unindexed.
 */
export class ProseIndexSearch {
  private handle: { epoch: string; db: SqliteDatabase } | null = null;
  private memo: { key: string; handle: { db: SqliteDatabase } | null; state: IndexState } | null = null;

  constructor(private readonly ledger: Db, private readonly prefix = proseIndexPrefix(ledger)) {}

  private open(): { epoch: string; db: SqliteDatabase } | null {
    const epoch = conversationRedactionEpoch(this.ledger);
    if (this.handle?.epoch === epoch) return this.handle;
    this.close();
    const file = proseIndexPath(this.prefix, epoch);
    if (!fs.existsSync(file)) return null;
    this.handle = { epoch, db: new SqliteDatabase(file, { readonly: true }) };
    return this.handle;
  }

  /**
   * The index's conversation rows and the coverage they give, recomputed only
   * when the ledger or the index has committed since the last query.
   */
  private state(handle: { db: SqliteDatabase } | null): IndexState {
    const key = `${this.ledger.pragma("data_version", { simple: true })}:${(this.ledger.prepare("SELECT total_changes() AS n").get() as { n: number }).n}:${handle ? handle.db.pragma("data_version", { simple: true }) : "none"}`;
    if (this.memo?.key === key && this.memo.handle === handle) return this.memo.state;
    const indexed = handle ? readIndexedRows(handle.db) : new Map<string, IndexedRow>();
    let documents = indexed.size;
    for (const row of indexed.values()) documents += row.block_rows;
    const state: IndexState = {
      bySeq: new Map([...indexed.values()].map(row => [row.seq, row])),
      documents,
      coverage: countCoverage(currentVersions(this.ledger), indexed, handle ? readStructureUnready(handle.db) : new Set()),
    };
    this.memo = { key, handle, state };
    return state;
  }

  coverage(): ProseIndexCoverage {
    return this.state(this.open()).coverage;
  }

  async search(query: ProseQuery): Promise<ProseSearchResult> {
    const handle = this.open();
    const { bySeq, documents, coverage } = this.state(handle);
    const terms = proseQueryTerms(query.text);
    if (!handle || terms.length === 0) return { hits: [], terms: terms.length, matchedConversations: 0, coverage };
    const groups = new Map<number, Accumulator>();
    const matching = handle.db.prepare("SELECT rowid FROM prose WHERE prose MATCH ?");
    const ranked = handle.db.prepare("SELECT rowid, rank FROM prose WHERE prose MATCH ?");
    let turn = performance.now();
    const pace = async (): Promise<void> => {
      if (performance.now() - turn < QUERY_TURN_MS) return;
      await new Promise<void>(resolve => setImmediate(resolve));
      if (query.signal?.aborted) throw query.signal.reason ?? new Error("prose search cancelled");
      turn = performance.now();
    };
    const accumulate = (term: number, rowid: number, rank: number): void => {
      const seq = Math.floor(rowid / SLOTS_PER_CONVERSATION);
      const slot = rowid - seq * SLOTS_PER_CONVERSATION;
      let group = groups.get(seq);
      if (!group) {
        group = { seq, best: new Float64Array(terms.length), matched: 0, titleMatched: false, positions: [] };
        groups.set(seq, group);
      }
      if (!(group.matched & (1 << term)) || rank < group.best[term]) group.best[term] = rank;
      group.matched |= 1 << term;
      if (slot === 0) group.titleMatched = true;
      else keepBest(group.positions, { position: slot - 1, rank });
    };
    for (let term = 0; term < terms.length; term += 1) {
      const rowids: number[] = [];
      for (const row of matching.iterate(terms[term]) as Iterable<{ rowid: number }>) {
        rowids.push(row.rowid);
        await pace();
      }
      // BM25 clamps the IDF of a term in at least half the documents to ~0, so
      // its rank orders nothing and computing it is the costliest part of a query.
      if (rowids.length * 2 >= documents) {
        for (const rowid of rowids) accumulate(term, rowid, 0);
        continue;
      }
      for (const row of ranked.iterate(terms[term]) as Iterable<{ rowid: number; rank: number }>) {
        accumulate(term, row.rowid, row.rank);
        await pace();
      }
    }
    const hits: ProseHit[] = [];
    for (const group of groups.values()) {
      const row = bySeq.get(group.seq);
      if (!row || (query.accept && !query.accept(row.conversation_id))) continue;
      hits.push({
        conversationId: row.conversation_id,
        sourceVersionId: row.source_version_id,
        score: group.best.reduce((sum, rank) => sum + rank, 0),
        matchedTerms: popcount(group.matched),
        titleMatched: group.titleMatched,
        positions: group.positions.map(entry => entry.position),
      });
    }
    hits.sort((left, right) => right.matchedTerms - left.matchedTerms || left.score - right.score || left.conversationId.localeCompare(right.conversationId));
    return { hits: hits.slice(0, Math.max(0, query.limit)), terms: terms.length, matchedConversations: hits.length, coverage };
  }

  close(): void {
    this.handle?.db.close();
    this.handle = null;
    this.memo = null;
  }
}

const searches = new WeakMap<Db, ProseIndexSearch>();

/** The ledger connection's one reader of the prose index. */
export function getProseIndexSearch(ledger: Db): ProseIndexSearch {
  let search = searches.get(ledger);
  if (!search) {
    search = new ProseIndexSearch(ledger);
    searches.set(ledger, search);
  }
  return search;
}

function keepBest(positions: Array<{ position: number; rank: number }>, entry: { position: number; rank: number }): void {
  if (positions.length === POSITIONS_PER_HIT && entry.rank >= positions[POSITIONS_PER_HIT - 1].rank) return;
  if (positions.length === POSITIONS_PER_HIT) positions.pop();
  let index = positions.length;
  while (index > 0 && positions[index - 1].rank > entry.rank) index -= 1;
  positions.splice(index, 0, entry);
}

function popcount(value: number): number {
  let count = 0;
  for (let rest = value; rest; rest &= rest - 1) count += 1;
  return count;
}
