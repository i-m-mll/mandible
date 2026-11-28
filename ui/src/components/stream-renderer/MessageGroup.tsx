import { toolCallActivity } from '../../../../src/presentation/model';
import { operationObservationForTool } from '../../../../src/presentation/tool-observation';
import { activityRunFacts,presentActivityRunFacts } from '../../../../src/presentation/activity-presentation';
// Bug: aa35aeb — Console tab renderer: one message group per assistant turn
// Bug: bce7370 — Adapted to use shared message-blocks components
// Bug: 236d03b — Fix 5: Per-block hover overlay with MessageActions

import type { ContentBlock, MessageGroupProps, ToolResultContentBlock, ToolUseContentBlock } from './types';
import type { ComponentChildren } from 'preact';
import { TextBlock } from '../message-blocks/TextBlock';
import { ThinkingBlock } from '../message-blocks/ThinkingBlock';
import { ToolUseBlock } from '../message-blocks/ToolUseBlock';
import { latestPlanIndex, PlanBlock } from '../message-blocks/PlanBlock';
import { MessageActions } from '../shared/MessageActions';
import { ToolCallGroup } from '../message-blocks/ToolCallGroup';

export function MessageGroup({
  turn,
  defaultThinkingExpanded,
  getBlockExpanded,
  onBlockExpandedChange,
  getDisclosureExpanded,
  onDisclosureExpandedChange,
  selectedBlockIds,
  selectMode,
  onToggleBlockSelect,
  onFork,
  onResume,
  headerMetadata,
}: MessageGroupProps<HTMLElement> & { headerMetadata?: ComponentChildren }): JSX.Element {
  const { assistantEvent, toolResults } = turn;
  const blocks = assistantEvent.message.content;
  const newestPlanIndex = latestPlanIndex(blocks);

  function renderBlock(block: ContentBlock, index: number, withinCollection = false): JSX.Element | null {
    let inner: JSX.Element | null = null;

    switch (block.type) {
      case 'text':
        inner = block.text.trim() ? (
          <TextBlock key={`text-${index}`} content={block.text} />
        ) : null;
        break;

      case 'thinking':
        // Bug: bce7370 — Fix 5: Keep thinking expanded while actively streaming
        // so the user can see thinking content accumulate. When streaming ends,
        // the block collapses intentionally rather than jarring.
        {
          const defaultExpanded = defaultThinkingExpanded;
          const expanded = getBlockExpanded?.(block, index, defaultExpanded);
          inner = (
            <ThinkingBlock
              key={`thinking-${index}`}
              content={block.thinking}
              headerMetadata={index === blocks.length - 1 ? headerMetadata : undefined}
              defaultCollapsed={!defaultExpanded}
              expanded={expanded}
              detailsAvailable={block.source?.detailsLoaded === false}
              onExpandedChange={(next, trigger) => onBlockExpandedChange?.(block, index, next, undefined, trigger)}
            />
          );
        }
        break;

      case 'plan':
        if (index !== newestPlanIndex) {
          return null;
        }
        inner = (
          <PlanBlock
            key={`plan-${index}`}
            content={block.text}
          />
        );
        break;

      case 'tool_use': {
        // Find the matching tool result from the user event
        const result: ToolResultContentBlock | null = toolResults.get(block.id) ?? null;
        // Tool disclosures are initially folded in both live and persisted
        // streams. Full input and result content appears only after expansion.
        const defaultExpanded = false;
        const expanded = getBlockExpanded?.(block, index, defaultExpanded);
        inner = (
          <ToolUseBlock
            key={`tool-${block.id}`}
            toolName={block.name}
            operationContext={block.source?.toolOperation}
            executionEvidence={result?.source?.toolExecution ?? block.source?.toolExecution ?? block.executionEvidence}
            observation={operationObservationForTool(toolCallActivity(block,turn))}
            headerMetadata={index === blocks.length - 1 ? headerMetadata : undefined}
            toolKind={block.toolKind}
            toolUseId={block.id}
            input={block.input}
            active={Boolean(block.executionActive && !result)}
            detailsAvailable={block.source?.detailsLoaded === false}
            result={result as import('../../../../src/presentation/types').ToolResultContentBlock | null}
            defaultExpanded={defaultExpanded}
            withinCollection={withinCollection}
            getDisclosureExpanded={getDisclosureExpanded ? (key,defaultExpanded)=>getDisclosureExpanded(`tool:${block.id}:${key}`,defaultExpanded) : undefined}
            onDisclosureExpandedChange={onDisclosureExpandedChange ? (key,next,trigger)=>onDisclosureExpandedChange(`tool:${block.id}:${key}`,next,trigger) : undefined}
            expanded={expanded}
            onExpandedChange={(next, trigger) => onBlockExpandedChange?.(block, index, next, result?.source ? [result.source] : [], trigger)}
            resultSelected={result?.source ? selectedBlockIds?.has(result.source.blockId) : false}
            selectMode={selectMode}
            onToggleResultSelect={result?.source && onToggleBlockSelect
              ? (shiftKey) => onToggleBlockSelect(result.source!.blockId, shiftKey)
              : undefined}
            onForkResult={result?.source?.dagUuid && onFork ? () => onFork(result.source!.dagUuid!) : undefined}
            onResumeResult={result?.source?.dagUuid && onResume ? () => onResume(result.source!.dagUuid!) : undefined}
          />
        );
        break;
      }

      default:
        return null;
    }

    if (!inner) return null;

    const source = block.source;
    return (
      <div
        key={`block-wrap-${index}`}
        className="message-block-wrapper contextual-action-owner"
        data-block-id={source?.blockId}
      >
        {inner}
        <MessageActions
          blockId={source?.blockId}
          onSelect={source && onToggleBlockSelect ? (shiftKey) => onToggleBlockSelect(source.blockId, shiftKey) : undefined}
          isSelected={source ? selectedBlockIds?.has(source.blockId) : false}
          selectMode={selectMode}
          onFork={source?.dagUuid && onFork ? () => onFork(source.dagUuid!) : undefined}
          onResume={source?.dagUuid && onResume ? () => onResume(source.dagUuid!) : undefined}
          dagUuid={source?.dagUuid}
          metadata={{ timestamp: source?.timestamp }}
        />
      </div>
    );
  }

  function renderBlocks(): Array<JSX.Element | null> {
    const rendered: Array<JSX.Element | null> = [];
    let index = 0;
    while (index < blocks.length) {
      if (blocks[index].type !== 'tool_use') {
        rendered.push(renderBlock(blocks[index], index));
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < blocks.length && blocks[end].type === 'tool_use') end += 1;
      const run = blocks.slice(index, end) as ToolUseContentBlock[];
      if (run.length < 2) {
        rendered.push(renderBlock(run[0], index));
        index = end;
        continue;
      }

      const groupId = `tool-group:${run[0].id}`;
      const expanded = getDisclosureExpanded?.(groupId, false);
      const memberRefs = run
        .flatMap((block) => [block.source?.blockId, toolResults.get(block.id)?.source?.blockId])
        .filter((blockId): blockId is string => Boolean(blockId))
        .join(' ');
      const presentation=presentActivityRunFacts(activityRunFacts(run.map(block=>toolCallActivity(block,turn))));
      rendered.push(
        <ToolCallGroup
          key={groupId}
          summary={presentation.summary}
          headerMetadata={end === blocks.length ? headerMetadata : undefined}
          icon={presentation.icon}
          expanded={expanded}
          onExpandedChange={(next, trigger) => onDisclosureExpandedChange?.(groupId, next, trigger)}
          memberRefs={memberRefs}
        >
          {run.map((block, offset) => renderBlock(block, index + offset, true))}
        </ToolCallGroup>,
      );
      index = end;
    }
    return rendered;
  }

  return (
    <div className="message-group">
      <div className="message-group__content">
        {renderBlocks()}
      </div>
    </div>
  );
}
