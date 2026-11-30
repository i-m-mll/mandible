import type { CSSProperties, HTMLAttributes, MouseEvent } from 'react';
import { FadeText, StatusIndicator } from '@window-shell/react/indicators';
import { sessionDisplayName } from '../../../src/session-name';
import type { SessionSummary } from '../api';
import { appTip } from '../components/shared/AppHoverTips';
import { ContextualAction } from '../components/shared/ContextualAction';
import { ReferenceRow } from '../components/shared/GroupedReferenceList';
import { AgentProviderMark } from '../components/shared/OfficialProviderMark';
import { sessionState } from '../components/shared/status';
import { Icon, type IconName } from '../components/icons/Icon';
import './session-lists.css';

/** Where the row opens its session: a link to follow, an action to run on a plain click, or both. */
export type SessionItemOpen = { href?: string; label?: string; run?(): void };
export type SessionItemAction = { label: string; icon: IconName; run(): void };

/**
 * A session or subagent listed as a reference: liveness, name, agent badge and task at rest; model, effort and any
 * secondary open action on hover; the provider mark at rest or on hover; and a trailing fact.
 */
export function SessionItemRow({ session, providerMarkAtRest, fact, open, secondary, depth, className, style, ...rest }: {
  session: SessionSummary;
  providerMarkAtRest: boolean;
  fact?: string | null;
  open?: SessionItemOpen;
  secondary?: SessionItemAction;
  /** Indentation, in tree levels. */
  depth?: number;
} & HTMLAttributes<HTMLDivElement>): JSX.Element {
  const name = sessionDisplayName(session);
  const mark = <AgentProviderMark provider={session.provider} className="session-list__provider" />;
  const content = (
    <>
      <StatusIndicator entry={sessionState(session.liveness)} display="icon" />
      <FadeText className="session-list__name">{name}</FadeText>
      {session.agent && session.agent !== name && <span className="type-badge type-badge--sm">{session.agent}</span>}
    </>
  );
  const run = open?.run;
  const click = run && ((event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    run();
  });
  const reference = open?.href
    ? <a className="session-list__link" href={open.href} onClick={click} {...appTip(open.label)}>{content}</a>
    : run
      ? <button type="button" className="session-list__link" onClick={run} {...appTip(open?.label)}>{content}</button>
      : <span className="session-list__link">{content}</span>;
  return (
    <ReferenceRow
      {...rest}
      className={`session-list__row${depth === undefined ? '' : ' session-list__row--nested'}${className ? ` ${className}` : ''}`}
      style={depth === undefined ? style : { ...style, '--session-list-depth': depth } as CSSProperties}
      data-session-id={session.id}
      reference={reference}
      summary={session.task && session.task !== name ? <FadeText className="session-list__summary">{session.task}</FadeText> : undefined}
      actions={secondary && (
        <ContextualAction aria-label={secondary.label} {...appTip(secondary.label)} onClick={secondary.run}>
          <Icon name={secondary.icon} size={14} />
        </ContextualAction>
      )}
      hover={(
        <>
          {session.model && <span className="session-list__fact">{session.model}</span>}
          {session.effort && <span className="session-list__fact">{session.effort}</span>}
          {!providerMarkAtRest && mark}
        </>
      )}
      trailing={providerMarkAtRest || fact ? (
        <>
          {providerMarkAtRest && mark}
          {fact && <span className="session-list__meta">{fact}</span>}
        </>
      ) : undefined}
    />
  );
}
