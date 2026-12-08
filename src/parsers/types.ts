// Chat log ingestion: normalized types for conversations from all sources.

import type { NormalizedUsageTelemetry } from "./context-usage.js";
import type { ConversationParent } from "../conversation-lineage.js";
import { readOpeningLine, type OpeningLine } from "../lineage-marker.js";

export type BlockType =
  | "user_message"
  | "assistant_message"
  | "thinking"
  | "plan"
  | "tool_use"
  | "tool_result"
  | "system"
  | "event";

export type Role = "user" | "assistant" | "system" | "tool";

export const CONVERSATION_SOURCES = ["claude_code", "codex", "antigravity"] as const;
export type ConversationSource = (typeof CONVERSATION_SOURCES)[number];

export type ActivityKind =
  | "reasoning-summary"
  | "thinking"
  | "tool-progress"
  | "tool-summary"
  | "status"
  | "information"
  | "diagnostic";

export type ChatContentCompletion = "streaming" | "complete";
export type ChatExecutionOutcome = "succeeded" | "failed" | "cancelled" | "unknown";

export type ToolExecutionEvidence = {
  state: "ongoing" | "completed" | "failed" | "cancelled" | "unknown";
  provenance: "provider-item" | "paired-result" | "native-wrapper" | "managed-generation";
};
export type ToolContinuationOrigin = {
  provider: "codex";
  session_id: string;
  native_tool_id: string;
  /** Presentation-only turn scope for continuation matching; never a canonical source identity. */
  native_turn_id?: string;
  position: number;
  source_record_ordinal: number;
  source_sub_block_ordinal: number;
};
export type ToolOperationContext = { origin: ToolContinuationOrigin; name: string; kind: string; input: unknown };

export interface ChatContentPart {
  type: "text";
  text: string;
  /** Provider-native content/summary part index, when the provider supplies one. */
  native_index?: number;
}

export interface ChatItemIdentity {
  provider: ConversationSource;
  session_id: string;
  /** Provider-native item/message identity. Absence is meaningful. */
  native_item_id?: string;
  native_turn_id?: string;
  native_tool_id?: string;
  native_content_index?: number;
  /** Verified transcript coordinates used only when reusable native identity is absent. */
  source_record_ordinal: number;
  source_sub_block_ordinal: number;
}

export interface ChatItemProvenance {
  source: "verified-provider-transcript" | "live-provider-event";
  provider: ConversationSource;
  source_event_type: string;
}

export interface ChatItemBase {
  identity: ChatItemIdentity;
  provenance: ChatItemProvenance;
  parts: ChatContentPart[];
  content_completion: ChatContentCompletion;
  /** Content completion never implies an execution outcome. */
  execution_outcome?: ChatExecutionOutcome;
}

/** Provider-authored turn intent (including Codex response channels and saved phases); content completion alone never establishes a final response. */
export type AssistantResponseClassification = "final" | "interim" | "unknown";

export interface MessageItem extends ChatItemBase {
  type: "message";
  assistant_response?: AssistantResponseClassification;
  role: "user" | "assistant" | "system";
}

export interface PlanItem extends ChatItemBase {
  type: "plan";
  role: "assistant";
}

export interface ToolCallItem extends ChatItemBase {
  type: "tool-call";
  role: "assistant" | "tool";
  phase: "call" | "result";
  /** Producer tool name; native MCP server namespaces are retained as mcp__<server>__<tool>. */
  tool_name?: string;
  tool_kind?: string;
  tool_id?: string;
  input?: unknown;
  output?: unknown;
  /** Explicit provider execution facts; absent when the source does not report them. */
  elapsed_ms?: number;
  exit_code?: number;
  process_id?: string;
  execution?: ToolExecutionEvidence;
}

export interface ActivityItem extends ChatItemBase {
  type: "activity";
  role: "assistant" | "system";
  activity_kind: ActivityKind;
  severity?: "info" | "warning" | "error";
  status?: string;
  elapsed_ms?: number;
  tool_name?: string;
  tool_id?: string;
  related_tool_ids?: string[];
  /** Display-only native local-command output discriminator. */
  local_command?: { stream: 'stdout' | 'stderr' };
}

export type ChatItem = MessageItem | PlanItem | ToolCallItem | ActivityItem;

export interface BlockMetadata {
  /** Presentation dependencies never alter native parent links or transcript content. */
  /** Presentation-only passthrough turn scope for verifying a continuation origin. */
  display_tool_turn_id?: string;
  display_reasoning_turn_id?: string;
  display_tool_origin?: ToolContinuationOrigin;
  display_tool_execution?: ToolExecutionEvidence;
  /** Hydrated only from the verified original call; never retained in the compact index. */
  display_tool_operation?: ToolOperationContext;
  display_tool_targets?: import('../presentation/activity-targets.js').ActivityTarget[];
  display_tool_operation_kind?: 'subagent-create' | 'subagent-resume';
  /** Proven session-task notification; bookkeeping and report remain in native content. */
  display_task_notification?: {summary:string;hasBody:boolean};
  /** Bounded native command facts; full output stays in canonical content. */
  display_local_command?:
    | { kind: 'invocation'; name: string; args: string }
    | { kind: 'output'; stream: 'stdout' | 'stderr'; summary: string; hasBody: boolean };
  execution_state?: "active" | "settled" | "unknown";
  tool_name?: string;
  tool_kind?: string;
  tool_id?: string;
  tool_input?: unknown;
  tool_output?: unknown;
  model?: string;
  token_usage?: { input: number; output: number; cache_read?: number };
  usage_telemetry?: NormalizedUsageTelemetry;
  /** Additive completion evidence for Chat, excluding provider answer echoes/timing bookkeeping; identity-bearing content and parts remain unchanged. */
  display_completion_parts?: ChatContentPart[];
  /** Presentation-only proof of a native ordered output framing block; normalized content remains intact. */
  display_tool_frame?: import('../presentation/tool-transport.js').NativeResultFrame;
  display_tool_content?: unknown;
  display_tool_error?: boolean;
  source_event_type?: string;
  visibility?: "default_hidden" | "default_visible";
  truncated?: boolean;
  signature?: string;
  /** Exact provider item/message identity used to reconcile provisional live output. */
  provider_message_id?: string;
  /** Provider-native turn identity shared by the prompt and its terminal receipt. */
  provider_turn_id?: string;
  /** Caller-supplied user-message identity echoed by the provider; also binds the normalized user Chat item. */
  client_intent_id?: string;
  /**
   * Zero-based native record ordinal used by the verified source reader, in
   * the transcript's logical bytes: for a Codex rollout that continues
   * another (history_base), its bases' records come first, so the ordinal
   * agrees with Codex's own `end_ordinal_exclusive`.
   */
  source_record_ordinal?: number;
  /** Stable order when one native record normalizes into several blocks. */
  source_sub_block_ordinal?: number;
  /** Native content-block index within one provider message/record. */
  provider_content_index?: number;
  /** Provider-neutral Chat item emitted by transcript normalization. */
  chat_item?: ChatItem;
}

export interface ConversationBlock {
  id: string;
  conversation_id: string;
  type: BlockType;
  role: Role;
  content: string;
  position: number;
  timestamp: string;
  parent_id: string | null;
  metadata: BlockMetadata;
  dag_uuid?: string | null;
  dag_parent_uuid?: string | null;
}

export interface Conversation {
  id: string;
  source: ConversationSource;
  source_hash: string;
  source_mtime: number;
  title: string;
  summary: string | null;
  started_at: string;
  ended_at: string | null;
  block_count: number;
  session_id: string;
  project_path: string | null;
  cwd: string | null;
  branch: string | null;
  model: string | null;
  /** The reasoning effort of the latest turn, where the provider records one. */
  effort: string | null;
  cli_version: string | null;
  is_sidechain: boolean;
  agent_id: string | null;
  /**
   * The session of the same provider this one was forked from: its history
   * begins as a copy of that session's. Fork lineage is not parentage; the
   * parent is the session that created this one to do part of its work. Null
   * when this parse saw no fork record, as an appended batch never does.
   */
  forked_from_session_id: string | null;
  starred: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

/** Logical JSONL extent; filesystem identity describes the selected physical representation. */
interface ParserSourceSnapshotBase {
  byteLength: number;
  completeLineCount: number;
  tailHash: string;
  filesystemDevice: string;
  filesystemInode: string;
}

/** Exact bytes parsed by a full JSONL read, through its last complete record. */
export interface FullParserSourceSnapshot extends ParserSourceSnapshotBase {
  kind: "full";
  contentHash: string;
}

/** Exact appended bytes consumed by an incremental JSONL parse. */
export interface AppendParserSourceSnapshot extends ParserSourceSnapshotBase {
  kind: "append";
  appendRanges: Array<{
    byteStart: number;
    byteEnd: number;
    contentHash: string;
  }>;
}

export type ParserSourceSnapshot = FullParserSourceSnapshot | AppendParserSourceSnapshot;

/** A subagent, the parsed session or one it spawned, and what its spawn call named its task: a description or task name, never its prompt. */
export interface SpawnTask {
  agentId: string;
  task: string;
}

export interface ParseResult {
  conversation: Omit<Conversation, "id" | "created_at" | "updated_at" | "starred" | "notes">;
  /**
   * The session that created this conversation as its subagent or child
   * thread, as the provider's own transcript records it (a subagent header, a
   * Claude subagent's sidecar, which names a spawning subagent by exact agent
   * ref, or the Codex `create_thread` delegation that created the thread
   * unless its marker declares a successor). Null when this parse batch carries no such
   * record: a top-level session, or an append batch without it.
   */
  parent: ConversationParent | null;
  /**
   * The first user message in this parse batch, read for the lineage marker.
   * Null when the batch carries no user message.
   */
  opening: TranscriptOpening | null;
  /**
   * The provider records this thread as created by another agent's tool call
   * rather than by a person (Codex `thread_source = agent_created_thread`).
   */
  createdByAgent: boolean;
  /** Subagents whose spawn this batch records, the session itself among them when it is one, each with its spawn task. */
  spawnTasks: SpawnTask[];
  blocks: Omit<ConversationBlock, "id" | "conversation_id">[];
  /** Parser-captured JSONL boundary used to keep source indexing aligned. */
  sourceSnapshot?: ParserSourceSnapshot;
  /** Provider-authored title metadata present in this parse batch. */
  providerTitle?: string;
  /** Provider record that supplied providerTitle, when precedence matters across batches. */
  providerTitleSource?: "custom-title" | "ai-title";
  /**
   * Client intent ids a later record assigns to an earlier user message, each
   * addressed to that message's position. The message block itself never
   * carries them, so its revision does not depend on whether the event arrived.
   */
  intents: ClientIntent[];
  /**
   * Codex exec cells this batch opens (the call the cell's continuations chain
   * back to) or closes (null), in record order.
   */
  cells: Array<{ cellId: string; position: number | null }>;
  /** The user message still awaiting its client intent event when the batch ends. */
  carry: ParserCarry;
}

/** A client intent id addressed to the user message at `position`. */
export type ClientIntent = { position: number; clientId: string };
/** Bounded parser state that earlier records leave in effect for the records appended after them. */
export type ParserCarry = {
  /** The Codex user message still awaiting its `user_message` event. */
  awaitingIntent: number | null;
  /** The model the first Codex turn_context named. */
  model: string | null;
};

export interface TranscriptOpening {
  /** Line 1 of the message, classified by the lineage marker grammar. */
  line: OpeningLine;
  /**
   * The session the provider records as having delivered this message when it
   * created the thread (the Codex `create_thread` delegation envelope).
   */
  creator: ConversationParent | null;
  /**
   * The batch was parsed from the start of the transcript, so this is the
   * conversation's first user message rather than the first one appended.
   */
  atStart: boolean;
}

/** The opening of a batch whose first user message is its own content. */
export function firstUserMessageOpening(
  blocks: readonly Pick<ConversationBlock, "type" | "content">[],
  atStart: boolean,
): TranscriptOpening | null {
  const first = blocks.find((block) => block.type === "user_message");
  return first ? { line: readOpeningLine(first.content), creator: null, atStart } : null;
}

/**
 * Earlier blocks an incremental parse links its records to. A parsed block is
 * a function of its own record and of earlier records; the parser never writes
 * onto an earlier block, it only reads one through this resolver.
 */
export interface PriorBlockResolver {
  /** The earlier call block with this native tool id. */
  toolCall(toolId: string): Promise<Omit<ConversationBlock, "id" | "conversation_id"> | undefined>;
  /** The earlier call that opened this still-open Codex exec cell. */
  cell(cellId: string): Promise<Omit<ConversationBlock, "id" | "conversation_id"> | undefined>;
  /** The bounded state the earlier records left in effect. */
  carry?: ParserCarry;
}

export interface IncrementalParseInput {
  filePath: string;
  raw: string;
  /** Verified native session identity when parsing an isolated durable record. */
  nativeSessionId?: string;
  /** Earlier blocks the parsed records refer to. Without it, references to earlier records stay unlinked. */
  resolver?: PriorBlockResolver;
  baseBlockCount: number;
  baseRecordCount?: number;
  sourceHash: string;
  sourceMtime: number;
}

export interface ParseOptions {
  /** Called periodically while the source is read, so the caller's queued priority work can run. */
  cooperate?: () => Promise<void>;
}

export interface ConversationParser {
  source: ConversationSource;
  canParse(filePath: string): boolean;
  parse(filePath: string, options?: ParseOptions): Promise<ParseResult | null>;
  parseIncremental?(input: IncrementalParseInput): Promise<ParseResult | null>;
}

export interface TranscriptChatItemInput {
  provider: ConversationSource;
  sessionId: string;
  sourceEventType: string;
  sourceRecordOrdinal: number;
  sourceSubBlockOrdinal: number;
  parts?: ChatContentPart[];
  activityKind?: ActivityKind;
  severity?: ActivityItem["severity"];
  status?: string;
  elapsedMs?: number;
  relatedToolIds?: string[];
  executionOutcome?: ChatExecutionOutcome;
  assistantResponse?: AssistantResponseClassification;
}

/** Attach the canonical durable Chat item without inventing provider identity or prose. */
export function attachTranscriptChatItem(
  block: Omit<ConversationBlock, "id" | "conversation_id">,
  input: TranscriptChatItemInput,
): void {
  const parts = input.parts ?? (block.content
    ? [{ type: "text" as const, text: block.content }]
    : []);
  const identity: ChatItemIdentity = {
    provider: input.provider,
    session_id: input.sessionId,
    source_record_ordinal: input.sourceRecordOrdinal,
    source_sub_block_ordinal: input.sourceSubBlockOrdinal,
    ...(block.metadata.provider_message_id
      ? { native_item_id: block.metadata.provider_message_id }
      : block.dag_uuid ? { native_item_id: block.dag_uuid } : {}),
    ...(block.metadata.provider_turn_id ? { native_turn_id: block.metadata.provider_turn_id } : {}),
    ...(block.metadata.tool_id ? { native_tool_id: block.metadata.tool_id } : {}),
    ...(block.metadata.provider_content_index !== undefined
      ? { native_content_index: block.metadata.provider_content_index }
      : {}),
  };
  const base: ChatItemBase = {
    identity,
    provenance: {
      source: "verified-provider-transcript",
      provider: input.provider,
      source_event_type: input.sourceEventType,
    },
    parts,
    content_completion: "complete",
    ...(input.executionOutcome ? { execution_outcome: input.executionOutcome } : {}),
  };

  let item: ChatItem | null = null;
  if (block.type === "user_message" || block.type === "assistant_message") {
    item = { ...base, type: "message", role: block.role as "user" | "assistant",
      ...(block.role === "assistant" ? { assistant_response: input.assistantResponse ?? "unknown" } : {}) };
  } else if (block.type === "plan") {
    item = { ...base, type: "plan", role: "assistant" };
  } else if (block.type === "tool_use" || block.type === "tool_result") {
    item = {
      ...base,
      type: "tool-call",
      role: block.role as "assistant" | "tool",
      phase: block.type === "tool_use" ? "call" : "result",
      ...(block.metadata.tool_name ? { tool_name: block.metadata.tool_name } : {}),
      ...(block.metadata.tool_kind ? { tool_kind: block.metadata.tool_kind } : {}),
      ...(block.metadata.tool_id ? { tool_id: block.metadata.tool_id } : {}),
      ...(block.metadata.tool_input !== undefined ? { input: block.metadata.tool_input } : {}),
      ...(block.metadata.tool_output !== undefined ? { output: block.metadata.tool_output } : {}),
    };
  } else if (input.activityKind) {
    item = {
      ...base,
      type: "activity",
      role: block.role === "assistant" ? "assistant" : "system",
      activity_kind: input.activityKind,
      ...(input.severity ? { severity: input.severity } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.elapsedMs !== undefined ? { elapsed_ms: input.elapsedMs } : {}),
      ...(block.metadata.tool_name ? { tool_name: block.metadata.tool_name } : {}),
      ...(block.metadata.tool_id ? { tool_id: block.metadata.tool_id } : {}),
      ...(input.relatedToolIds?.length ? { related_tool_ids: input.relatedToolIds } : {}),
    };
  }
  if (item) block.metadata.chat_item = item;
}
