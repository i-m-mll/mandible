import type { ReactNode } from 'react';
import type { EntityKind } from '../../../../src/app-routes';
import type { RequestType, ResolverMatch } from '../../../../src/contracts';
import type { EntityRouteResolution } from '../../hooks/useEntityRoute';
import { renderInlineMarkdown } from '../../lib/markdown';
import { routeWithParams } from '../../routing';
import { StatusIndicator } from '@window-shell/react/indicators';
import { badgeToneStyle, VOCABULARY, vocabularyCue } from './vocabulary';
import { agendaItemState, requestState, issueState } from './status';
import { DetailPaneNotice } from './DetailPaneNotice';
import { SidebarItemBadge } from './SidebarItemRow';
import { DetailPaneShell } from './DetailPaneShell';

const KIND_LABEL: Record<EntityKind, string> = {
  issue: 'Issue',
  request: 'Request',
  artifact: 'Artifact',
  briefing: 'Briefing',
  'agenda-item': 'Agenda item',
};

type UnopenedEntityRoute = Extract<EntityRouteResolution, { status: 'resolving' | 'not_found' | 'ambiguous' | 'failed' }>;

/** Whether an entity path's resolution leaves its view without an entity to open. */
export function isUnopenedEntityRoute(resolution: EntityRouteResolution): resolution is UnopenedEntityRoute {
  return resolution.status !== 'none' && resolution.status !== 'resolved';
}

function RouteStatePane({ children }: { children?: ReactNode }): JSX.Element {
  return (
    <DetailPaneShell className="entity-route-state" bodyClassName="entity-route-state__body">
      <div className="entity-route-state__content">{children}</div>
    </DetailPaneShell>
  );
}

/** The card an unopened entity path presents, headed by its one-sentence explanation. */
function RouteStateCard({ heading, children }: { heading: ReactNode; children?: ReactNode }): JSX.Element {
  return (
    <section className="ledger-comment-card">
      <div className="ledger-comment-card__header"><span>{heading}</span></div>
      {children}
    </section>
  );
}

/** The facets the candidate's own list row shows, so same-prefix candidates can be told apart. */
function MatchFacets({ match }: { match: ResolverMatch }): JSX.Element | null {
  switch (match.kind) {
    case 'issue':
      return (
        <span className="ledger-issue-detail__labels">
          {match.project ? <SidebarItemBadge>{match.project}</SidebarItemBadge> : null}
          <StatusIndicator entry={issueState(match)} display="icon" />
        </span>
      );
    case 'request': {
      const requestType = (match.type ?? 'merge') as RequestType;
      const type = vocabularyCue(VOCABULARY.requestType, requestType);
      return (
        <span className="ledger-issue-detail__labels">
          {match.repo ? <SidebarItemBadge>{match.repo}</SidebarItemBadge> : null}
          {type ? <span className="type-badge type-badge--sm" style={badgeToneStyle(type.tone)}>{type.label}</span> : null}
          <StatusIndicator entry={requestState(match.status, requestType)} display="icon" />
        </span>
      );
    }
    case 'artifact':
      return match.role ? <SidebarItemBadge>{match.role}</SidebarItemBadge> : null;
    case 'briefing':
      return null;
    case 'agenda-item':
      return <StatusIndicator entry={agendaItemState(match.item_kind, match.status)} display="icon" />;
  }
}

/** The detail pane of an entity path that opened no entity: resolving, not found, ambiguous or failed. */
export function EntityRouteState({ kind, resolution }: { kind: EntityKind; resolution: UnopenedEntityRoute }): JSX.Element {
  const label = KIND_LABEL[kind];
  switch (resolution.status) {
    case 'resolving':
      return <RouteStatePane />;
    case 'failed':
      return (
        <RouteStatePane>
          <DetailPaneNotice
            severity="error"
            source={`entity-route:${kind}`}
            title={`${label} could not be opened`}
            actions={<button type="button" onClick={resolution.retry}>Retry</button>}
          >
            {resolution.error}
          </DetailPaneNotice>
        </RouteStatePane>
      );
    case 'not_found':
      return (
        <RouteStatePane>
          <RouteStateCard heading={<>{label} ID <code className="detail-pane-header__display-ref">{resolution.ref}</code> was not found.</>} />
        </RouteStatePane>
      );
    case 'ambiguous': {
      const more = resolution.total - resolution.matches.length;
      return (
        <RouteStatePane>
          <RouteStateCard heading={<>{label} ID <code className="detail-pane-header__display-ref">{resolution.ref}</code> is ambiguous. Please choose one of the following:</>}>
            <div className="ledger-child-list" role="list">
              {resolution.matches.map((match) => (
                <a
                  key={`${match.kind}:${match.ref}`}
                  role="listitem"
                  className="ledger-dependency-row"
                  href={routeWithParams({ kind: 'entity', entity: match.kind, ref: match.ref })}
                >
                  <code>{match.ref}</code>
                  {match.kind === 'issue' && match.title
                    ? <strong dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(match.title) }} />
                    : <strong>{match.title}</strong>}
                  <MatchFacets match={match} />
                </a>
              ))}
            </div>
            {more > 0 ? <p className="text-muted">and {more} more</p> : null}
          </RouteStateCard>
        </RouteStatePane>
      );
    }
  }
}

/** The content of a path outside the route table. */
export function RouteNotFound({ path }: { path: string }): JSX.Element {
  return (
    <RouteStatePane>
      <RouteStateCard heading={<>Page <code className="detail-pane-header__display-ref">{path}</code> was not found.</>} />
    </RouteStatePane>
  );
}
