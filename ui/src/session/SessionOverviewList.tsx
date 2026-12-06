import { useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { FadeText, StatusIndicator } from '@window-shell/react/indicators';
import { entityHref } from '../../../src/app-routes';
import type { BriefingDirective } from '../../../src/feedback/briefing-directives';
import { overviewItemReviewText } from '../../../src/session-overview/review-text';
import type { SessionOverview } from '../api';
import type { ManagedReminder, OverviewItem, RequestType, SessionOverviewApproval } from '../../../src/contracts';
import { MarkdownDocument, type MarkdownDirective, type MarkdownDirectiveRenderer } from '../components/MarkdownDocument';
import { DisclosureChevronIcon } from '../components/shared/DisclosureChevronIcon';
import { GroupedReferenceList, ReferenceRow, type ReferenceGroup } from '../components/shared/GroupedReferenceList';
import { IssueReferenceRow } from '../components/shared/IssuePill';
import { useSidebarFold } from '../components/shared/sidebar-fold';
import { requestState, STATES } from '../components/shared/status';
import { formatRelativeTime } from '../lib/format';
import { BRIEFING_MARKDOWN_PREVIEW, BriefingDirectiveControls } from '../views/feedback/BriefingDirectiveControls';
import './session-lists.css';

/** Whose move a row is: the user's, the agent's while it waits, nobody's (a note), or settled. */
type OverviewGroupKey = 'move' | 'waiting' | 'notes' | 'closed';

const GROUP_TITLES: Record<OverviewGroupKey, string> = { move: 'Your move', waiting: 'Waiting', notes: 'Notes', closed: 'Closed' };
const ITEM_GROUP: Record<OverviewItem['kind'], OverviewGroupKey> = { ask: 'move', wait: 'waiting', note: 'notes' };

function itemGroup(item: OverviewItem): OverviewGroupKey {
  return item.state.status === 'closed' ? 'closed' : ITEM_GROUP[item.kind];
}

/** The rows that are the user's move: open `ask` items and requests awaiting the user's approval. */
export function overviewUserMoveCount(overview: SessionOverview): number {
  return overview.approvals.length + overview.items.filter(item => itemGroup(item) === 'move').length;
}

/** Whether the overview has any row to show. */
export function overviewHasRows(overview: SessionOverview): boolean {
  return overview.items.length + overview.approvals.length + overview.reminders.length > 0;
}

const NO_DIRECTIVE_VALUE = null;
const NO_DECORATIONS: [] = [];
const ignore = () => undefined;

/** An item's body, with its answer fields drawn by the briefing directive controls. */
function OverviewItemBody({ item }: { item: OverviewItem }): JSX.Element {
  const bodyOffset = overviewItemReviewText(item).length - item.body.length;
  const directives = useMemo(() => new Map<number, BriefingDirective>(item.directives.map(directive => {
    const shift = (offset: number) => offset - bodyOffset;
    return [shift(directive.start_offset), {
      ...directive,
      start_offset: shift(directive.start_offset), end_offset: shift(directive.end_offset),
      body_start_offset: shift(directive.body_start_offset), body_end_offset: shift(directive.body_end_offset),
      variants: directive.variants.map(variant => ({ ...variant,
        start_offset: shift(variant.start_offset), end_offset: shift(variant.end_offset),
        body_start_offset: shift(variant.body_start_offset), body_end_offset: shift(variant.body_end_offset) })),
    }];
  })), [item.directives, bodyOffset]);
  const latest = useRef(directives);
  latest.current = directives;
  const [hosts, setHosts] = useState<ReadonlyMap<HTMLElement, number>>(() => new Map());
  const allowlist = useMemo(() => {
    const render: MarkdownDirectiveRenderer = Object.assign((node: MarkdownDirective, owner: Document) => {
      const element = owner.createElement('div');
      queueMicrotask(() => setHosts(current => new Map(current).set(element, node.start)));
      return { element, destroy: () => queueMicrotask(() => setHosts(current => {
        const next = new Map(current);
        next.delete(element);
        return next;
      })) };
    }, { accepts: (node: MarkdownDirective) => node.kind === 'container' && latest.current.get(node.start)?.end_offset === node.end });
    return new Map([['spec-item', render]]);
  }, []);
  return (
    <div className="session-overview-list__body">
      <MarkdownDocument value={item.body} readOnly ariaLabel={item.title} directives={allowlist} previewPolicy={BRIEFING_MARKDOWN_PREVIEW} />
      {[...hosts].map(([element, start]) => {
        const directive = directives.get(start);
        return directive ? createPortal(
          <BriefingDirectiveControls
            item={{ id: `${item.id}:${directive.key}`, directive, revision: {
              response_type: directive.type, required: directive.required, options: directive.options, variants: directive.variants,
            } }}
            source={item.body} current={NO_DIRECTIVE_VALUE} canInteract={false} decorations={NO_DECORATIONS}
            onSelect={ignore} onDecorationClick={ignore} />,
          element,
        ) : null;
      })}
    </div>
  );
}

function itemAge(item: OverviewItem): string {
  return formatRelativeTime(item.state.status === 'closed' ? item.state.closed_at : item.updated_at);
}

function ItemRow({ item, expanded, onToggle }: { item: OverviewItem; expanded: boolean; onToggle(): void }): JSX.Element {
  const closed = item.state.status === 'closed' ? item.state : null;
  const foldable = item.body.trim() !== '';
  const content = (
    <>
      <span className="session-overview-list__ordinal">{item.ordinal}</span>
      <FadeText className="session-list__name">{item.title}</FadeText>
      {foldable && <DisclosureChevronIcon expanded={expanded} />}
    </>
  );
  return (
    <ReferenceRow
      className="session-list__row session-overview-list__item"
      data-overview-item={item.ordinal}
      reference={foldable
        ? <button type="button" className="session-list__link" aria-expanded={expanded} onClick={onToggle}>{content}</button>
        : <span className="session-list__link">{content}</span>}
      summary={closed ? <FadeText className="session-list__summary">{closed.outcome}</FadeText> : undefined}
      trailing={<span className="session-list__meta">{itemAge(item)}</span>}
      detail={foldable && expanded ? <OverviewItemBody item={item} /> : undefined}
    />
  );
}

function ApprovalRow({ approval }: { approval: SessionOverviewApproval }): JSX.Element {
  return (
    <ReferenceRow
      className="session-list__row session-list__row--issue"
      data-request-id={approval.request_id}
      reference={(
        <IssueReferenceRow
          href={entityHref('request', approval.short_id)}
          label={approval.short_id}
          title={approval.title}
          state={requestState('pending', approval.type as RequestType)}
        />
      )}
      trailing={<span className="session-list__meta">{formatRelativeTime(approval.created_at)}</span>}
    />
  );
}

function ReminderRow({ reminder }: { reminder: ManagedReminder }): JSX.Element {
  return (
    <ReferenceRow
      className="session-list__row"
      data-reminder-id={reminder.id}
      reference={(
        <span className="session-list__link">
          <StatusIndicator entry={STATES.reminder[reminder.lifecycle]} display="icon" />
          <FadeText className="session-list__name">{reminder.revision.payload.message}</FadeText>
        </span>
      )}
      trailing={<span className="session-list__meta">{formatRelativeTime(reminder.created_at)}</span>}
    />
  );
}

/**
 * A session's overview as groups of rows by whose move each is: requests awaiting approval with open `ask` items, then
 * what the agent waits on (its `wait` items and armed reminders), notes, and closed items, folded at first. Fold state
 * of groups and items is kept in the browser.
 */
export function SessionOverviewList({ overview }: { overview: SessionOverview }): JSX.Element {
  const fold = useSidebarFold('session-overview');
  const rows: Record<OverviewGroupKey, ReactNode[]> = { move: [], waiting: [], notes: [], closed: [] };
  rows.move.push(...overview.approvals.map(approval => <ApprovalRow key={`request:${approval.request_id}`} approval={approval} />));
  rows.waiting.push(...overview.reminders.map(reminder => <ReminderRow key={`reminder:${reminder.id}`} reminder={reminder} />));
  for (const item of overview.items) {
    const key = `item:${item.id}`;
    rows[itemGroup(item)].push(
      <ItemRow key={key} item={item} expanded={fold.expanded(key, false)} onToggle={() => fold.toggle(key, false)} />,
    );
  }
  const groups: ReferenceGroup[] = (Object.keys(GROUP_TITLES) as OverviewGroupKey[]).map(key => ({
    key: `group:${key}`, title: GROUP_TITLES[key], rows: rows[key], foldedByDefault: key === 'closed',
  }));
  return (
    <div className="session-overview-list">
      <GroupedReferenceList groups={groups} fold={fold} />
    </div>
  );
}
