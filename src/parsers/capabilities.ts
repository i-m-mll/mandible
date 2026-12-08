import type { BlockType, ConversationSource, Role } from "./types.js";

export interface ParserCapability {
  source: ConversationSource;
  display_name: string;
  source_globs: string[];
  block_types: BlockType[];
  roles: Role[];
  tool_metadata: {
    tool_name: boolean;
    tool_kind: boolean;
    tool_id: boolean;
    tool_input: boolean;
    tool_output: boolean;
  };
  notes: string[];
}

export const PARSER_CAPABILITIES: ParserCapability[] = [
  {
    source: "codex",
    display_name: "Codex",
    source_globs: [
      "~/.codex/sessions/**/*.jsonl",
      "~/.codex/archived_sessions/**/*.jsonl",
    ],
    block_types: ["user_message", "assistant_message", "thinking", "plan", "tool_use", "tool_result", "system", "event"],
    roles: ["user", "assistant", "tool", "system"],
    tool_metadata: {
      tool_name: true,
      tool_kind: true,
      tool_id: true,
      tool_input: true,
      tool_output: true,
    },
    notes: [
      "Assistant response channels or saved phases preserve explicit final/commentary intent; absent evidence remains unknown. Empty routine task completion metadata is hidden in Chat while substantive completion messages and diagnostics remain available.",
      "Additional completion evidence is presentation metadata; existing normalized content, parts and source identity proofs remain unchanged. Completion-only last_agent_message echoes and started_at/completed_at/duration_ms/time_to_first_token_ms bookkeeping contribute no Chat content.",
      "Tool uses come from function_call/custom_tool_call response items.",
      "Chat retains producer-verified string and ordered-block script running/completed/terminated frames, reported segment timing and source-ordered cell continuation origins as presentation evidence; canonical output, identity and parent links remain unchanged. Passthrough turn hints scope only continuation matching and never populate canonical turn identity. Cell reuse replaces prior bindings and terminal receipts retire them. Sparse reads verify exact original call dependencies.",
      "A block is a function of its own record and earlier records: a result's execution evidence stays on the result, and each cell continuation keeps its own frame's state. The execution chain reads its state from its latest member.",
      "Isolated result hydration and appended records link to earlier calls and open cells through a resolver; framing is admitted only from the matching verified parent call.",
      "Live app-server tools retain qualified MCP server/tool names, explicit duration, exit/process facts, MCP content and dynamic content items when supplied.",
      "Echoed user_message client_id binds the preceding native user Chat item to its exact submission intent, as an intent addressed to that item's position; the user block itself does not carry it.",
      "Subagent threads are sidechain conversations whose parent is the thread named in the rollout header's session_meta.source.subagent spawn record.",
      "Conversation effort is the effort of the latest turn_context record.",
      "A subagent thread reports its own spawn task: the task name its parent's spawn_agent call gave, read as the last segment of the header's agent_path. The spawn message itself is encrypted.",
      "Line 1 of the first user message is read for the lineage marker; a message delivered in a create_thread <codex_delegation> envelope is read from its <input>, and its <source_thread_id> is the thread's creator. thread_source = agent_created_thread marks a thread another agent created.",
      "Messages, plans, tools, and semantic activity expose metadata.chat_item using the shared provider-neutral contract.",
      "Reasoning summary arrays preserve ordered provider-authored parts; readable reasoning content is separate and encrypted content is never normalized. Native passthrough turn scope is display-only evidence for adjacent complete-payload reasoning equivalence and never changes canonical item identity.",
      "Tool names are stored in metadata.tool_name.",
      "Function call outputs without call identity are provider transport records and remain only in the source rollout; identified but unpaired outputs remain transcript diagnostics.",
      "Incremental ingestion parses complete appended JSONL records and links them to earlier calls and open cells through the structure cache.",
      "Hidden token_count event blocks preserve Codex task-total/latest accounting and model capacity; current context remains explicitly unavailable because the provider exposes no resident occupancy field.",
      "Unknown system/event kinds remain transcript-visible even if marked default_hidden, so provider drift fails visibly.",
      "Archived rollouts under archived_sessions are watched and parsed; `codex archive`/`codex unarchive` is tracked as a source move, not a deletion.",
      "Conversation identity is the id of the rollout's first session_meta; later session_meta records describe embedded ancestry. The first session_meta's forked_from_id is the conversation's fork origin, which is not its parent.",
      "A rollout whose first session_meta carries history_base = {thread_id, end_ordinal_exclusive, end_byte_offset} continues another rollout: a further page of the same thread (rollout-<ts>-<thread>_<id>.jsonl, named by the id after the underscore), a rewrite after an edited message, or a fork. Its transcript is the base's transcript up to end_byte_offset of the base file's own bytes, then its own records, recursively; a thread's rollouts are one conversation whose current source is its latest rollout. A rollout whose base is missing, or does not end a record at end_byte_offset, is not indexed.",
    ],
  },
  {
    source: "claude_code",
    display_name: "Claude Code",
    source_globs: ["~/.claude/projects/**/*.jsonl"],
    block_types: ["user_message", "assistant_message", "thinking", "plan", "tool_use", "tool_result", "system", "event"],
    roles: ["user", "assistant", "tool", "system"],
    tool_metadata: {
      tool_name: true,
      tool_kind: true,
      tool_id: true,
      tool_input: true,
      tool_output: true,
    },
    notes: [
      "Only stop_reason end_turn proves a final assistant response; tool_use, max_tokens and stop_sequence are nonfinal, and absent evidence remains unknown.",
      "Provider stop_reason end_turn, max_tokens, and stop_sequence mark normalized assistant execution as settled; tool_use remains active and absent stop evidence remains unknown.",
      "Tool uses come from assistant content blocks with type tool_use.",
      "Tool results come from user content blocks with type tool_result and exact tool_use IDs establish terminal execution evidence. Missing results and assistant stop_reason tool_use alone do not prove current execution; absent result timestamps never establish duration.",
      "Chat retains native tool-result content/media and error facts as presentation-only evidence; canonical flattened content and parts are unchanged.",
      "Exact historical user and system/local_command envelopes expose display-only invocation/output facts; native role, XML content and source identity remain unchanged. Stdout/stderr content is projected once.",
      "User task-notification envelopes require native session-task origin, system promptSource and task_notification turnOrigin before Chat projects authored summary/result as an unlinked tool-summary event. Raw role, content, UUID and source positions stay unchanged; repeated native notifications remain distinct.",
      "Agent/Task operation hints distinguish create from resume/to; structured toolUseResult.agentId supplies scoped subagent targets with authored description labels, not guessed standalone session IDs. The result block carries those targets; the call carries only what its own input says.",
      "Spawn tasks pair toolUseResult.agentId with the spawn call's description, and a subagent transcript reports its own from the description in its agent-<id>.meta.json sidecar; resumes and prompts never supply one.",
      "Messages, tools, thinking, progress, summaries, and informational records expose metadata.chat_item using the shared provider-neutral contract.",
      "Native content-block indexes preserve ordered siblings that share one Claude message identity.",
      "Task subagent transcripts under <session>/subagents/agent-*.jsonl, and legacy sibling agent-*.jsonl transcripts, are sidechain conversations identified by the sessionId their records carry and the agent id in their file name; their parent is the subagent their agent-<id>.meta.json sidecar names as parentAgentId, exactly, or else that session's main thread. Copies in a fork's subagents/ directory are further paths of the origin's subagents.",
      "A main transcript's identity is its file name stem. A fork or resumed-as-new session starts with records copied from its origin and stamped with the origin's sessionId; that id is the conversation's fork origin, not its parent.",
      "Line 1 of the first user message is read for the lineage marker.",
      "Conversation effort is params.output_config.effort of the latest api-request record; a transcript without one has no effort.",
      "Incremental ingestion parses complete appended JSONL records and links tool results to earlier calls through the structure cache.",
      "Assistant usage blocks preserve message accounting but do not infer current context; authoritative occupancy comes only from Claude statusline telemetry.",
      "Known user_meta and system records are hidden provider bookkeeping; unknown system/event kinds remain transcript-visible.",
    ],
  },
];

export function getParserCapability(source: ConversationSource): ParserCapability | null {
  return PARSER_CAPABILITIES.find((capability) => capability.source === source) ?? null;
}
