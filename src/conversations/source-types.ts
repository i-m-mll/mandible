import type {
  BlockType,
  ConversationBlock,
  ConversationSource,
  ParserSourceSnapshot,
  ParseResult,
  Role,
} from "../parsers/types.js";

/** Durable source availability. Missing/stale sources retain all identities. */
export type ConversationSourceAvailability =
  | "available"
  | "missing"
  | "stale"
  | "unsupported"
  | "unchecked";

export type ConversationSourceCustodyState =
  | "provider"
  | "requested"
  | "capturing"
  | "verified"
  | "mirroring"
  | "sealed"
  | "error";

export interface ConversationSourceEpochs {
  parserFormat: string;
  parserVersion: string;
  normalizationVersion: string;
  redactionEpoch: number;
}

export function conversationSourceEpochsMatch(
  actual: ConversationSourceEpochs,
  expected: ConversationSourceEpochs,
): boolean {
  return actual.parserFormat === expected.parserFormat
    && actual.parserVersion === expected.parserVersion
    && actual.normalizationVersion === expected.normalizationVersion
    && actual.redactionEpoch === expected.redactionEpoch;
}

export interface ConversationSourceDescriptor extends ConversationSourceEpochs {
  sourceId: string;
  conversationId: string;
  provider: ConversationSource;
  nativeSessionId: string;
  availability: ConversationSourceAvailability;
  custodyState: ConversationSourceCustodyState;
  currentVersionId: string | null;
  positionSpaceId: string | null;
  publicationRevision: number;
  unavailableReason: string | null;
}

export interface ConversationSourceAlias {
  id: string;
  sourceId: string;
  rootKind: "provider" | "managed_custody";
  rootPath: string;
  relativePath: string;
  path: string;
  aliasKind: "active" | "archive" | "provider" | "managed";
  availability: ConversationSourceAvailability;
}

export interface ConversationSourceVersion extends ConversationSourceEpochs {
  id: string;
  sourceId: string;
  contentSha256: string;
  byteLength: number;
  fileMtimeMs: number | null;
  /** Physical provider generation, independent of logical byteLength/contentSha256. */
  filesystemDevice: string | null;
  filesystemInode: string | null;
  filesystemCtimeNs: string | null;
  availability: ConversationSourceAvailability;
  custodyState: ConversationSourceCustodyState;
  generation: "sealed_sha256" | "legacy_hash";
}

/** Locator fields are verified against an already-opened descriptor. */
export interface ConversationBlockLocator extends ConversationSourceEpochs {
  sourceVersionId: string;
  recordOffset: number;
  recordLength: number;
  recordHash: string;
  recordOrdinal: number;
  subBlockOrdinal: number;
  normalizationCheckpointId: string | null;
}

export interface SourceBackedConversationBlock {
  id: string;
  conversation_id: string;
  type: BlockType;
  role: Role;
  content: string;
  position: number;
  timestamp: string | null;
  parent_id: string | null;
  metadata_json: string;
  dag_uuid: string | null;
  dag_parent_uuid: string | null;
  locator: ConversationBlockLocator | null;
}

export type SourceReadFailureKind = "stale" | "unavailable" | "unsupported" | "not_found" | "cancelled";

export type SourceReadResult<T> =
  | { status: "source"; value: T; sourceVersionId: string }
  | { status: SourceReadFailureKind; reason: string };

export interface SourceBlockPage {
  blocks: SourceBackedConversationBlock[];
  total: number;
  offset: number;
  limit: number;
}

export interface RecordConversationSourceInput extends ConversationSourceEpochs {
  conversationId: string;
  provider: ConversationSource;
  nativeSessionId: string;
  filePath: string;
  /** Full parser-observed SHA-256 when available; append markers are omitted. */
  expectedContentHash?: string;
  /** Parser-captured full extent or incremental append range for JSONL sources. */
  sourceSnapshot?: ParserSourceSnapshot;
  /**
   * Parser output used to prepare disposable native-source navigation.
   */
  blocks: ReadonlyArray<Omit<ConversationBlock, "id" | "conversation_id">>;
  structuralMode?: "replace" | "append";
  blockCount?: number;
  /** Facts the parsed records address to positions, and the parser state the next append resumes from. */
  links?: ParsedLinks;
}

/** What a parse batch addresses to positions beyond its own blocks. */
export type ParsedLinks = Pick<ParseResult, "intents" | "cells" | "awaitingIntent">;

export interface RecordConversationSourceAliasInput {
  sourceId: string;
  rootKind: "provider" | "managed_custody";
  rootPath: string;
  relativePath: string;
  aliasKind: "active" | "archive" | "provider" | "managed";
  availability?: ConversationSourceAvailability;
}

export interface UpdateConversationSourceCustodyInput {
  sourceId: string;
  sourceVersionId: string;
  sourceContentSha256: string;
  custodyState: ConversationSourceCustodyState;
  custodyRef?: string | null;
  captureConsistency?: string | null;
  verification?: Record<string, unknown>;
}

export const CURRENT_CONVERSATION_SOURCE_EPOCHS: Readonly<ConversationSourceEpochs> = Object.freeze({
  parserFormat: "provider-jsonl",
  parserVersion: "2",
  normalizationVersion: "2",
  redactionEpoch: 0,
});
