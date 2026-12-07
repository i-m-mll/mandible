import { maskUnverifiedCandidates } from "../credential-leak-scan.js";
import type { Db } from "../db.js";
import { ConversationSourceReader, type SourceScanOptions, type SourceScanProgress } from "./source-reader.js";
import type { SourceReadResult, SourceReadFailureKind } from "./source-types.js";
import { ConversationSourceStore } from "./source-store.js";
import { readConversationSourceReadiness } from "./source-readiness.js";
import { logicalSourceMayContain } from "./logical-source.js";
import { conversationRedactionEpoch } from "./prose-index.js";

/**
 * The literal scan behind `exact=true`: every candidate transcript is parsed
 * from its verified source and matched as one lowercase substring. Nothing is
 * retained between searches; ranked keyword search is the prose index.
 */

const MAX_CONCURRENT_PARSES = 4;
const PROBE_WINDOW = 64;
const SCAN_TURN_MS = 10;

export interface SearchConversationSource {
  conversationId: string;
  sourceVersionId: string;
}

export interface SearchBlockSource {
  id: string;
  conversationId: string;
  type: string;
  role: string;
  position: number;
  content: string;
}

/** Native-source access for the exact scan. */
export interface ConversationSearchSourceAdapter {
  describe(conversationIds: readonly string[]): SearchConversationSource[];
  scanMaskedBlocks(
    conversationId: string,
    visitor: (block: SearchBlockSource) => "stop" | void | Promise<"stop" | void>,
    options?: SourceScanOptions,
  ): Promise<SourceReadResult<SourceScanProgress>>;
  /** `null` means no sound shortlist is available, so every input is parsed. */
  shortlistMaskedBlocks?(conversationIds: readonly string[], needle: string, signal?: AbortSignal): Promise<ReadonlySet<string> | null>;
  redactionEpoch(): string;
}

export interface ConversationSearchMetrics {
  parsed_conversations: number;
  parsed_blocks: number;
  shortlisted: number;
  exact_verified_blocks: number;
  /** Inputs decided before any limit ended the search; failed ones included. */
  examined_conversations: number;
  max_parse_concurrency: number;
  /** Includes logical open/decode and sealed-version proof; excludes parsing. */
  source_verification_ms: number;
  elapsed_ms: number;
}

const RAW_VERBATIM_RUNS = /[A-Za-z0-9 _.:@-]+/g;

/** The longest needle fragment provider JSON stores verbatim; any match must contain it. */
export function rawShortlistLiteral(needle: string): string | null {
  const longest = (needle.match(RAW_VERBATIM_RUNS) ?? []).reduce((best, run) => run.length > best.length ? run : best, "");
  return longest.length >= 3 ? longest.toLowerCase() : null;
}

export interface ConversationSearchMatch {
  conversation_id: string;
  block_id: string;
  snippet: string;
  block_type: string;
  role: string;
  position: number;
}

export interface ConversationSearchFailure {
  conversation_id: string;
  status: SourceReadFailureKind;
  reason: string;
}

export class SourceBackedConversationSearchSourceAdapter implements ConversationSearchSourceAdapter {
  private readonly store: ConversationSourceStore;
  private readonly reader: ConversationSourceReader;
  constructor(private readonly db: Db) {
    this.store = new ConversationSourceStore(db);
    this.reader = new ConversationSourceReader(db);
  }
  describe(conversationIds: readonly string[]): SearchConversationSource[] {
    const latest = this.store.latestSources(conversationIds);
    return conversationIds.flatMap(conversationId => {
      const sourceVersionId = latest.get(conversationId)?.currentVersionId;
      return sourceVersionId ? [{ conversationId, sourceVersionId }] : [];
    });
  }
  async scanMaskedBlocks(
    conversationId: string,
    visitor: (block: SearchBlockSource) => "stop" | void | Promise<"stop" | void>,
    options: SourceScanOptions = {},
  ): Promise<SourceReadResult<SourceScanProgress>> {
    const current = this.store.resolveConversation(conversationId);
    if (!options.expectedSourceVersionId || options.expectedSourceVersionId === current?.currentVersionId) {
      const readiness = readConversationSourceReadiness(this.db, conversationId);
      if (readiness.status !== "ready") return {
        status: readiness.status === "repair_needed" ? "unsupported" : "unavailable", reason: readiness.reason,
      };
    }
    return this.reader.scanBlocks(conversationId, block => visitor({
      id: block.id, conversationId: block.conversation_id, type: block.type,
      role: block.role, position: block.position, content: maskUnverifiedCandidates(block.content).text,
    }), options);
  }
  async shortlistMaskedBlocks(conversationIds: readonly string[], needle: string, signal?: AbortSignal): Promise<ReadonlySet<string> | null> {
    const literal = rawShortlistLiteral(needle);
    if (!literal) return null;
    const shortlisted = new Set<string>();
    for (const conversationId of conversationIds) {
      const { sourcePath, sourceVersionId } = readConversationSourceReadiness(this.db, conversationId);
      const version = sourceVersionId ? this.store.resolveVersion(sourceVersionId) : null;
      // An unreadable source stays listed: only the exact scan can report why.
      const mayMatch = signal?.aborted || !sourcePath || !version || await logicalSourceMayContain(sourcePath, literal, version, signal).catch(() => true);
      if (mayMatch) shortlisted.add(conversationId);
    }
    return shortlisted;
  }
  redactionEpoch(): string {
    return conversationRedactionEpoch(this.db);
  }
}

/** A window of about 80 characters either side of the first case-insensitive occurrence of `needleLower`. */
export function snippetFor(text: string, needleLower: string): string | null {
  const index = text.toLowerCase().indexOf(needleLower);
  if (index < 0) return null;
  return snippetAt(text, index, needleLower.length);
}

export function snippetAt(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 80);
  const end = Math.min(text.length, index + length + 80);
  const snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "..." : ""}${snippet}${end < text.length ? "..." : ""}`;
}

/** Bounds concurrent transcript parses across every search on one ledger. */
export class ConversationExactScanner {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly source: ConversationSearchSourceAdapter, private readonly maxConcurrentParses = MAX_CONCURRENT_PARSES) {}

  private async parse<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    let acquired = true;
    if (this.active >= this.maxConcurrentParses) {
      acquired = await new Promise<boolean>(resolve => {
        const grant = () => { signal?.removeEventListener("abort", cancel); resolve(true); };
        const cancel = () => {
          const index = this.waiters.indexOf(grant);
          if (index >= 0) this.waiters.splice(index, 1);
          resolve(false);
        };
        this.waiters.push(grant);
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();
      });
    } else this.active += 1;
    if (!acquired) return run();
    try { return await run(); }
    finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active -= 1;
    }
  }

  async search(input: {
    conversationIds: readonly string[];
    needle: string;
    blockType?: string | null;
    limit: number;
    signal?: AbortSignal;
    expectedSourceVersions?: Readonly<Record<string, string>>;
    expectedBlockCounts?: Readonly<Record<string, number>>;
    expectedModels?: Readonly<Record<string, string | null>>;
  }): Promise<{ matches: ConversationSearchMatch[]; failures: ConversationSearchFailure[]; metrics: ConversationSearchMetrics }> {
    const started = performance.now();
    let turn = performance.now();
    const pace = async (): Promise<void> => {
      if (performance.now() - turn < SCAN_TURN_MS) return;
      await new Promise<void>(resolve => setImmediate(resolve));
      turn = performance.now();
    };
    const needleLower = input.needle.toLowerCase();
    const metrics: ConversationSearchMetrics = {
      parsed_conversations: 0, parsed_blocks: 0, shortlisted: 0, exact_verified_blocks: 0,
      examined_conversations: 0, max_parse_concurrency: 0, source_verification_ms: 0, elapsed_ms: 0,
    };
    const redactionEpoch = this.source.redactionEpoch();
    const failures: ConversationSearchFailure[] = [];
    const matches: ConversationSearchMatch[] = [];
    const settled = new Set<string>();
    const scanOne = (item: SearchConversationSource) => this.parse(input.signal, async (): Promise<ConversationSearchMatch | null> => {
      metrics.max_parse_concurrency = Math.max(metrics.max_parse_concurrency, this.active);
      metrics.parsed_conversations += 1;
      if (input.signal?.aborted) {
        failures.push({ conversation_id: item.conversationId, status: "cancelled", reason: "conversation search cancelled" });
        return null;
      }
      let match: ConversationSearchMatch | null = null;
      const result = await this.source.scanMaskedBlocks(item.conversationId, async block => {
        await pace();
        if (input.blockType && block.type !== input.blockType) return;
        metrics.exact_verified_blocks += 1;
        const snippet = snippetFor(block.content, needleLower);
        if (snippet === null) return;
        match = { conversation_id: block.conversationId, block_id: block.id, snippet, block_type: block.type, role: block.role, position: block.position };
        return "stop";
      }, { signal: input.signal, expectedSourceVersionId: item.sourceVersionId,
        expectedBlockCount: input.expectedBlockCounts?.[item.conversationId], expectedModel: input.expectedModels?.[item.conversationId],
        onVerification: milliseconds => { metrics.source_verification_ms += milliseconds; } });
      if (result.status !== "source") {
        failures.push({ conversation_id: item.conversationId, status: result.status, reason: result.reason });
        return null;
      }
      if (result.sourceVersionId !== item.sourceVersionId) {
        failures.push({ conversation_id: item.conversationId, status: "stale", reason: "conversation source version changed during search" });
        return null;
      }
      if (this.source.redactionEpoch() !== redactionEpoch) {
        failures.push({ conversation_id: item.conversationId, status: "stale", reason: "search redaction facts changed" });
        return null;
      }
      metrics.parsed_blocks += result.value.readBlocks;
      return match;
    });
    for (let windowStart = 0; windowStart < input.conversationIds.length && matches.length < input.limit; windowStart += PROBE_WINDOW) {
      if (input.signal?.aborted) break;
      await pace();
      const windowIds = input.conversationIds.slice(windowStart, windowStart + PROBE_WINDOW);
      const described = new Map(this.source.describe(windowIds).map(item => [item.conversationId, item]));
      const work: SearchConversationSource[] = [];
      for (const conversationId of windowIds) {
        const item = described.get(conversationId);
        if (!item) {
          failures.push({ conversation_id: conversationId, status: "not_found", reason: "conversation source was not found" });
          continue;
        }
        const expected = input.expectedSourceVersions?.[conversationId];
        work.push(expected === undefined ? item : { conversationId, sourceVersionId: expected });
      }
      const shortlist = work.length > 0 && this.source.shortlistMaskedBlocks
        ? await this.source.shortlistMaskedBlocks(work.map(item => item.conversationId), input.needle, input.signal)
        : null;
      const pending = shortlist === null ? work : work.filter(item => shortlist.has(item.conversationId));
      metrics.shortlisted += shortlist === null ? 0 : pending.length;
      const pendingIds = new Set(pending.map(item => item.conversationId));
      for (const conversationId of windowIds) if (!pendingIds.has(conversationId)) settled.add(conversationId);
      let decided = windowIds.length - pending.length;
      for (let batchStart = 0; batchStart < pending.length && matches.length < input.limit; batchStart += this.maxConcurrentParses) {
        const batch = pending.slice(batchStart, batchStart + this.maxConcurrentParses);
        decided += batch.length;
        const batchMatches = await Promise.all(batch.map(scanOne));
        const cancelled = new Set(failures.filter(failure => failure.status === "cancelled").map(failure => failure.conversation_id));
        for (const item of batch) if (!cancelled.has(item.conversationId)) settled.add(item.conversationId);
        for (const match of batchMatches) {
          if (match) matches.push(match);
          if (matches.length >= input.limit) break;
        }
      }
      metrics.examined_conversations += decided;
    }
    metrics.elapsed_ms = Math.round((performance.now() - started) * 100) / 100;
    if (input.signal?.aborted) {
      // Every conversation is then accounted for: read to a verdict, failed, or cancelled before one.
      const failed = new Set(failures.map(failure => failure.conversation_id));
      for (const conversationId of input.conversationIds) {
        if (!failed.has(conversationId) && !settled.has(conversationId)) failures.push({ conversation_id: conversationId, status: "cancelled", reason: "conversation search cancelled" });
      }
      metrics.examined_conversations = input.conversationIds.length;
    }
    return { matches, failures, metrics };
  }
}

const scanners = new WeakMap<Db, ConversationExactScanner>();

export function getConversationExactScanner(db: Db): ConversationExactScanner {
  let scanner = scanners.get(db);
  if (!scanner) {
    scanner = new ConversationExactScanner(new SourceBackedConversationSearchSourceAdapter(db));
    scanners.set(db, scanner);
  }
  return scanner;
}
