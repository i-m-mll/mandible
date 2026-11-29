import { useEffect, useState } from 'react';
import { parseIssueRefTarget } from '../../../../src/ledger/authored-references';
import { FadeText, StatusIndicator } from '@window-shell/react/indicators';
import { issueRouteHref, resolveResourceRef } from '../../resource-refs';
import type { StatusEntry } from './status';
import { appTip } from './AppHoverTips';

type IssuePillProps = {
  /** Any issue ref: `<id>` or `<project>/<id>`, as stored or authored. */
  issueRef: string;
  /** The project or repo the ref was written in; a bare ref resolves there first. */
  context?: string;
  layout?: 'pill' | 'row' | 'compact-row';
};

type ResolvedIssue = {
  shortId: string;
  projectRef: string;
  title: string;
  sameProject: boolean;
};

const resolutions = new Map<string, Promise<ResolvedIssue | null>>();

function resolveIssue(issueRef: string, context: string | undefined): Promise<ResolvedIssue | null> {
  const key = `${context ?? ''}\u0000${issueRef}`;
  let pending = resolutions.get(key);
  if (!pending) {
    pending = resolveResourceRef(`issue:${issueRef}`, { project: context })
      .then((result) => {
        const entity = result.status === 'resolved' ? result.entity : null;
        if (!entity || typeof entity.id !== 'string') return null;
        const projectRef = typeof entity.project_key === 'string' ? entity.project_key : '';
        return {
          shortId: typeof entity.short_id === 'string' && entity.short_id ? entity.short_id : entity.id.slice(0, 7),
          projectRef,
          title: typeof entity.title === 'string' ? entity.title : '',
          sameProject: result.detail?.same_project === true,
        };
      })
      .catch(() => {
        resolutions.delete(key);
        return null;
      });
    resolutions.set(key, pending);
  }
  return pending;
}

/**
 * A linked issue: its id, qualified with its project when that is not the
 * context's, and its title. Unresolvable refs render verbatim.
 */
export function IssuePill({ issueRef, context, layout = 'pill' }: IssuePillProps): JSX.Element {
  const ref = issueRef.trim();
  const [state, setState] = useState<{ ref: string; issue: ResolvedIssue | null } | null>(null);

  useEffect(() => {
    let active = true;
    void resolveIssue(ref, context).then((issue) => {
      if (active) setState({ ref, issue });
    });
    return () => {
      active = false;
    };
  }, [ref, context]);

  const issue = state?.ref === ref ? state.issue : undefined;
  const row = layout !== 'pill';
  if (issue) {
    const label = issue.sameProject || !issue.projectRef ? issue.shortId : `${issue.projectRef}/${issue.shortId}`;
    const href = issueRouteHref(issue.shortId, issue.projectRef || context);
    if (row) return <IssueReferenceRow href={href} label={label} title={issue.title} compact={layout === 'compact-row'} />;
    return (
      <a
        className="issue-pill"
        href={href}
        onClick={(event) => event.stopPropagation()}
        title={issue.title ? `${label} ${issue.title}` : label}
      >
        <span className="issue-pill__id">{label}</span>
        {issue.title && <FadeText className="issue-pill__title">{issue.title}</FadeText>}
      </a>
    );
  }
  const className = row ? `issue-reference-row${layout === 'compact-row' ? ' issue-reference-row--compact' : ''}` : 'issue-pill';

  const target = parseIssueRefTarget(ref);
  const unresolved = issue === null;
  return (
    <a
      className={`${className}${unresolved ? ' issue-pill--unresolved' : ''}`}
      href={issueRouteHref(target?.issue ?? ref, target?.project ?? context)}
      onClick={(event) => event.stopPropagation()}
      title={unresolved ? `No issue matches ${ref}` : ref}
    >
      <span className={row ? 'issue-pill issue-pill__id' : 'issue-pill__id'}>{ref}</span>
    </a>
  );
}

/**
 * A linked issue as a row: its id pill and its title, with its state when the row knows it. `onOpen` lets the host
 * open the issue in place; otherwise the link navigates through the app's link handling.
 */
export function IssueReferenceRow({ href, label, title, state, tip, compact = false, onOpen }: {
  href: string;
  /** The issue's id, qualified with its project when that is not the context's. */
  label: string;
  title: string;
  state?: StatusEntry;
  /** The row's hover tip. A compact row keeps its title on one line; a title it cuts short tips its full text. */
  tip?: string;
  compact?: boolean;
  onOpen?(): void;
}): JSX.Element {
  return (
    <a
      className={`issue-reference-row${compact ? ' issue-reference-row--compact' : ''}`}
      href={href}
      onClick={onOpen && ((event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpen();
      })}
      {...appTip(tip)}
    >
      {state && <StatusIndicator entry={state} display="icon" />}
      <span className="issue-pill issue-pill__id">{label}</span>
      {title && (compact ? <FadeText className="issue-pill__title">{title}</FadeText> : <span className="issue-pill__title">{title}</span>)}
    </a>
  );
}
