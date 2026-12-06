import { useQueries } from '@tanstack/react-query';
import { useMemo } from 'react';
import { resolvedArtifactRecord } from '../../../src/artifact-identity';
import { useViewActive, type AppRightSidebarTab } from '../app-shell';
import { queryClient } from '../query/client';
import { artifactResolutionOptions, detailQueryData, issueDetailOptions } from '../query/details';
import { compactLongIdSegments, displayResourceRef } from '../resource-refs';
import { artifactTitle } from '../views/artifacts';
import { ReferenceDetailContent } from '../views/reference-detail';
import type { EntityTab } from './sidebar-state';

/** Each entity tab's title by tab id, once its entity has been read; until then the tab carries its link text. */
export function useEntityTitles(tabs: readonly EntityTab[]): ReadonlyMap<string, string> {
  const active = useViewActive();
  const issues = tabs.filter(tab => tab.target.kind === 'issue');
  const artifacts = tabs.filter(tab => tab.target.kind === 'artifact');
  const issueTitles = useQueries({
    queries: issues.map(({ target }) => ({
      ...issueDetailOptions(target.ref, target.kind === 'issue' ? target.repoId : undefined),
      enabled: active,
    })),
  }, queryClient);
  const artifactTitles = useQueries({
    queries: artifacts.map(({ target }) => ({ ...artifactResolutionOptions(target.ref), enabled: active })),
  }, queryClient);
  const entries: [string, string][] = [];
  issues.forEach((tab, index) => {
    const detail = detailQueryData(issueTitles[index]!, issueDetailOptions(tab.target.ref, tab.target.kind === 'issue' ? tab.target.repoId : undefined));
    if (detail?.title) entries.push([tab.id, detail.title]);
  });
  artifacts.forEach((tab, index) => {
    const record = resolvedArtifactRecord(detailQueryData(artifactTitles[index]!, artifactResolutionOptions(tab.target.ref)));
    if (record) entries.push([tab.id, artifactTitle(record)]);
  });
  const key = JSON.stringify(entries);
  return useMemo(() => new Map(JSON.parse(key) as [string, string][]), [key]);
}

function entityShortRef(tab: EntityTab): string {
  return tab.target.kind === 'issue' ? compactLongIdSegments(tab.target.ref) : displayResourceRef(tab.target.ref).replace(/^artifact:/i, '');
}

/** An entity tab of the chat's right area. */
export function entityTab(tab: EntityTab, title: string | undefined, { onKeep, onClose }: {
  onKeep(): void;
  onClose(): void;
}): AppRightSidebarTab {
  return {
    id: tab.id,
    label: title ?? tab.target.label,
    icon: tab.target.kind === 'issue' ? 'issues' : 'artifacts',
    text: entityShortRef(tab),
    scrollOwner: 'detail',
    onClose,
    content: <ReferenceDetailContent target={tab.target} presentation="sidebar" />,
    ...tab.kept ? {} : {
      transient: true,
      commands: [{ id: `entity-tab.keep:${tab.id}`, title: 'Keep open', enabled: true as const, run: onKeep }],
    },
  };
}
