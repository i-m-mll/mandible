import { type Dispatch, type SetStateAction, useMemo, useRef, useState } from 'react';

import { ViewSidebar } from '../../components/ViewSidebar';
import { VIEW_SIDEBAR_GEOMETRY } from '../../view-sidebar-geometry';
import { SidebarSearchFilterHeader } from '../../components/shared/SidebarSearchFilterHeader';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { copyText } from '../../components/shared/DetailHeaderIdentity';
import { SidebarBriefingBundleIcon, SidebarGroupNodeHeader, sidebarGroupNodeClassName, type SidebarGroupNodeHeaderProps } from '../../components/shared/SidebarGroupNode';
import type { SidebarTreeNesting, SidebarTreeNode } from '../../components/shared/sidebar-tree';
import {
  SidebarItemBadge,
  SidebarItemOverflowMenu,
  SidebarItemRow,
} from '../../components/shared/SidebarItemRow';
import { useRegisterCommands, type EntityCommand, type MandibleCommand } from '../../commands';
import { appPath } from '../../../../src/app-routes';
import { shortRouteId } from '../../routing';
import {
  orderFeedbackCollections,
  type FeedbackCollection,
} from './collection-model';
import { briefingSubgroupKey, migrateBriefingFold, type BriefingCollectionViewState } from './collection-view-state';
import { useSidebarFold } from '../../components/shared/sidebar-fold';
import { setBriefingLifecycle, type BriefingBundle, type BriefingBundleLayoutEntry, type BriefingGroup } from '../../api';
import { indexBriefingGroupBundleOwners, resolveBriefingGroupProjection } from './briefing-group-projection';
import { mergeSidebarSubsetOrder, reconcileSidebarOrder, type SidebarReorderBinding } from '../../components/shared/sidebar-order';
import { useSidebarReorder } from '../../hooks/useSidebarReorder';
import { Icon } from '../../components/icons/Icon';
import { SidebarArrangedList, useSidebarArrangement, type SidebarArrangedRowContext } from '../../components/shared/SidebarArrangement';
import { EntityFilterMenu, entityFilterCount, useEntityQuery } from '../../components/shared/EntityFilterMenu';
import { matchesEntityFilter, type EntityFilter } from '../../query/entity-filter';
import { useProjectLabels } from '../../hooks/useProjectLabels';
import { BRIEFING_DECLARATION, BRIEFING_GROUP_DECLARATION, type EntityDeclaration, type EntityField } from '../../types/entity-metadata';

type TopLevelEntry =
  | { kind: 'group'; id: string; entry: { group: BriefingGroup; projection: ReturnType<typeof resolveBriefingGroupProjection>; layout: Exclude<BriefingBundleLayoutEntry, { kind: 'tracked' }>[]; groupMatches: boolean } }
  | { kind: 'bundle'; id: string; entry: BriefingBundle }
  | { kind: 'briefing'; id: string; entry: FeedbackCollection };

const topLevelId = (top: TopLevelEntry): string => top.id;

function topLevelLabel(top: TopLevelEntry): string {
  return top.kind === 'group' ? top.entry.group.name : top.kind === 'bundle' ? top.entry.name : top.entry.label;
}

function topLevelField(key: string): EntityField<TopLevelEntry> | null {
  const briefing = BRIEFING_DECLARATION.fields.find((field) => field.key === key);
  const group = BRIEFING_GROUP_DECLARATION.fields.find((field) => field.key === key);
  const base = briefing ?? group;
  if (!base) return null;
  const value = (top: TopLevelEntry) => {
    if (key === 'title') return topLevelLabel(top);
    if (top.kind === 'bundle' && (key === 'created' || key === 'updated')) return key === 'created' ? top.entry.createdAt : top.entry.updatedAt;
    if (top.kind === 'briefing') return briefing ? briefing.value(top.entry) : key === 'lifecycle' ? 'active' : null;
    if (top.kind === 'group') return group ? group.value(top.entry.group) : null;
    return key === 'lifecycle' ? 'active' : null;
  };
  return { ...base, value } as EntityField<TopLevelEntry>;
}

/**
 * The Briefing and Briefing-group declarations read through the sidebar's top-level entries: a group or bundle
 * belongs to its members' projects, a Briefing outside a group is active, and only a Briefing has the Briefing fields.
 */
const TOP_LEVEL_DECLARATION: EntityDeclaration<TopLevelEntry> = {
  entity: 'briefing',
  fields: [...new Set([...BRIEFING_GROUP_DECLARATION.fields, ...BRIEFING_DECLARATION.fields].map((field) => field.key))]
    .flatMap((key) => topLevelField(key) ?? []),
  search: (top) => (top.kind === 'briefing' ? BRIEFING_DECLARATION.search(top.entry) : [topLevelLabel(top)]),
  projects: (top) => top.kind === 'group'
    ? BRIEFING_GROUP_DECLARATION.projects(top.entry.group)
    : top.kind === 'bundle'
      ? [...new Set(top.entry.members.flatMap((member) => BRIEFING_DECLARATION.projects(member.briefing)))]
      : BRIEFING_DECLARATION.projects(top.entry),
  naturalOrder: BRIEFING_DECLARATION.naturalOrder,
  defaultSort: BRIEFING_DECLARATION.defaultSort,
};

/** A group as a top-level entry, for reading its fields: they depend on the group alone. */
function groupEntry(group: BriefingGroup): TopLevelEntry {
  return { kind: 'group', id: `group:${group.id}`, entry: { group } } as Extract<TopLevelEntry, { kind: 'group' }>;
}

/** A query's field constraints alone, for entries whose name the search text is matched against separately. */
function fieldsOnly(filter: EntityFilter): EntityFilter {
  return { ...filter, text: '' };
}

/** A query without its lifecycle: a group's members take the lifecycle of the group they are shown in. */
function withoutLifecycle(filter: EntityFilter): EntityFilter {
  const { lifecycle: _lifecycle, ...values } = filter.values;
  return { ...filter, values };
}

type CollectionsSidebarProps = {
  collections: readonly FeedbackCollection[];
  bundles?: readonly BriefingBundle[];
  groups?: readonly BriefingGroup[];
  confirmedLoaded?: boolean;
  hidden?: boolean;
  selectedCollectionId: string | null;
  selectedGroupId?: string | null;
  viewState: BriefingCollectionViewState;
  setViewState: Dispatch<SetStateAction<BriefingCollectionViewState>>;
  onSelect(collection: FeedbackCollection): void;
  onSelectGroup?(group: BriefingGroup): void;
};

export function CollectionsSidebar({
  collections,
  bundles = [],
  groups = [],
  confirmedLoaded = false,
  hidden = false,
  selectedCollectionId,
  selectedGroupId = null,
  viewState,
  setViewState,
  onSelect,
  onSelectGroup,
}: CollectionsSidebarProps): JSX.Element {
  const [filterPanelOpen, setFilterPanelOpen] = useState(false);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [copyFailure, setCopyFailure] = useState<string | null>(null);
  const projectLabel = useProjectLabels();
  const allTopLevel = useMemo(() => [
    ...groups.map(groupEntry),
    ...collections.map((entry): TopLevelEntry => ({ kind: 'briefing', id: `briefing:${entry.id}`, entry })),
  ], [collections, groups]);
  const briefingQuery = useEntityQuery(TOP_LEVEL_DECLARATION, viewState.query, allTopLevel, projectLabel);
  const lifecycle = briefingQuery.filter.values.lifecycle?.[0] ?? 'active';
  const searchText = briefingQuery.filter.text.trim().toLocaleLowerCase();
  const filtered = useMemo(
    () => collections.filter((entry) => matchesEntityFilter(briefingQuery.model, briefingQuery.filter, { kind: 'briefing', id: entry.id, entry })),
    [briefingQuery.filter, briefingQuery.model, collections],
  );
  const ordered = useMemo(() => orderFeedbackCollections(filtered), [filtered]);
  const filteredIds = useMemo(() => new Set(filtered.map((collection) => collection.id)), [filtered]);
  const memberIds = useMemo(() => {
    const filter = withoutLifecycle(briefingQuery.filter);
    return new Set(collections
      .filter((entry) => matchesEntityFilter(briefingQuery.model, filter, { kind: 'briefing', id: entry.id, entry }))
      .map((collection) => collection.id));
  }, [briefingQuery.filter, briefingQuery.model, collections]);
  const containedBriefingIds = useMemo(() => new Set([
    ...bundles,
    ...groups.flatMap((group) => [
      ...(group.current ? [group.current] : []),
      ...group.updates,
      ...(group.history ?? []).flatMap((entry) => [
        ...(entry.priorBase ? [entry.priorBase] : []),
        entry.proposal,
        ...(entry.resultingBase ? [entry.resultingBase] : []),
      ]),
    ]),
  ].flatMap((bundle) => bundle.members.map((member) => member.briefing.id))), [bundles, groups]);
  const groupedBundleIds = useMemo(() => new Set(
    groups.flatMap((group) => [
      ...(group.current ? [group.current.id] : []),
      ...group.updates.map((update) => update.id),
      ...(group.history ?? []).flatMap((entry) => [
        ...(entry.priorBase ? [entry.priorBase.id] : []),
        entry.proposal.id,
        ...(entry.resultingBase ? [entry.resultingBase.id] : []),
      ]),
    ]),
  ), [groups]);
  const groupBundleOwners = useMemo(() => indexBriefingGroupBundleOwners(groups), [groups]);
  const lifecycleGroups = useMemo(() => groups.filter((group) => matchesEntityFilter(
    briefingQuery.model,
    { text: '', values: { lifecycle: [lifecycle] } },
    groupEntry(group),
  )), [briefingQuery.model, groups, lifecycle]);
  const visibleBundles = useMemo(() => lifecycle === 'archived' ? [] : bundles.filter((bundle) => !groupedBundleIds.has(bundle.id)).map((bundle) => ({
    ...bundle,
    members: bundle.members.filter((member) => filteredIds.has(member.briefing.id)),
  })).filter((bundle) => bundle.members.length > 0), [
    bundles,
    filteredIds,
    groupedBundleIds,
    lifecycle,
  ]);
  const visibleGroups = useMemo(() => lifecycleGroups.map((group) => {
    const projection = resolveBriefingGroupProjection(
      group,
      viewState.selectedGroupUpdateIds[group.id],
      groupBundleOwners,
    );
    const { layoutSource } = projection;
    const groupMatches = group.name.toLocaleLowerCase().includes(searchText)
      && matchesEntityFilter(briefingQuery.model, fieldsOnly(briefingQuery.filter), groupEntry(group));
    type SidebarEntry = Exclude<BriefingBundleLayoutEntry, { kind: 'tracked' }>;
    const layout = (layoutSource?.layout ?? []).flatMap((entry): SidebarEntry[] => {
      if (entry.kind === 'briefing') {
        return groupMatches || memberIds.has(entry.briefing.id) ? [entry] : [];
      }
      if (entry.kind === 'tracked') return [];
      const briefings = groupMatches
        ? entry.briefings
        : entry.briefings.filter((briefing) => memberIds.has(briefing.id));
      return briefings.length > 0 ? [{ ...entry, briefings }] : [];
    });
    return { group, projection, layout, groupMatches };
  }).filter((entry) => entry.layout.length > 0), [
    lifecycleGroups,
    memberIds,
    briefingQuery.filter,
    briefingQuery.model,
    searchText,
    viewState.selectedGroupUpdateIds,
    groupBundleOwners,
  ]);
  const unbundled = useMemo(() => ordered.filter((collection) => !containedBriefingIds.has(collection.id)),
    [ordered, containedBriefingIds]);
  const canonicalTopLevel = useMemo(() => [
    ...visibleGroups.map((entry) => ({ kind: 'group' as const, id: `group:${entry.group.id}`, entry })),
    ...visibleBundles.map((entry) => ({ kind: 'bundle' as const, id: `bundle:${entry.id}`, entry })),
    ...unbundled.map((entry) => ({ kind: 'briefing' as const, id: `briefing:${entry.id}`, entry })),
  ], [unbundled, visibleBundles, visibleGroups]);
  const searching = Boolean(searchText);
  const fold = useSidebarFold('briefing', searching, migrateBriefingFold);
  const arrangement = useSidebarArrangement<TopLevelEntry>({
    view: 'briefings',
    declaration: TOP_LEVEL_DECLARATION,
    rows: canonicalTopLevel,
    getId: topLevelId,
    projectLabel,
    rowLabel: topLevelLabel,
    searching,
    filtered: searching || briefingQuery.constrained > 0,
  });
  const sidebarOrder = arrangement.order;
  const sections = useMemo(() => arrangement.sections.map((section) => {
    if (arrangement.sort.value !== 'natural') return section;
    const byId = new Map(section.rows.map((entry) => [entry.id, entry]));
    const rows = reconcileSidebarOrder(section.rows.map((entry) => entry.id), sidebarOrder.value.briefingTopLevelIds)
      .flatMap((id) => byId.get(id) ?? []);
    return { ...section, rows };
  }), [arrangement.sections, arrangement.sort.value, sidebarOrder.value.briefingTopLevelIds]);
  const orderedArrangement = { ...arrangement, sections };
  const rest = sections.find((section) => section.kind === 'rest')?.rows ?? [];
  const topLevelReorder = useSidebarReorder({
    ids: rest.map((entry) => entry.id),
    disabled: !sidebarOrder.ready || searching
      || lifecycle !== 'active' || arrangement.sort.value !== 'natural',
    label: (id) => {
      const target = rest.find((entry) => entry.id === id);
      return target ? topLevelLabel(target) : id;
    },
    onCommit: (ids) => sidebarOrder.patch((current) => ({
      ...current,
      briefingTopLevelIds: mergeSidebarSubsetOrder(
        current.briefingTopLevelIds,
        rest.map((entry) => entry.id),
        ids,
      ),
    })),
  });
  const copyBriefingLink = (briefingId: string) => {
    const target = new URL(appPath({ kind: 'entity', entity: 'briefing', ref: shortRouteId(briefingId) }), window.location.origin).href;
    copyText(target).then(
      () => setCopyFailure(null),
      (error: unknown) => setCopyFailure(`Copy link failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  };

  const selectGroupRef = useRef(onSelectGroup);
  selectGroupRef.current = onSelectGroup;
  const openGroupCommands = useMemo(() => new Map(groups.map((group): [string, EntityCommand] => [group.id, {
    id: `briefingGroup.open:${group.id}`,
    title: 'Open overview',
    label: `Open ${group.name} overview`,
    context: 'view',
    icon: 'info',
    enabled: true,
    run: () => selectGroupRef.current?.(group),
  }])), [groups]);
  useRegisterCommands(useMemo(() => [...openGroupCommands.values()], [openGroupCommands]));

  const lifecycleCommand = (
    target: { kind: 'briefing' | 'group'; id: string; label: string; archived: boolean },
  ): MandibleCommand => ({
    id: target.archived ? `${target.kind}.restore` : `${target.kind}.archive`,
    title: target.archived ? 'Restore' : 'Archive',
    label: `${target.archived ? 'Restore' : 'Archive'} ${target.label}`,
    enabled: true,
    run: async () => {
      setLifecycleError(null);
      try {
        await setBriefingLifecycle({ kind: target.kind, id: target.id }, !target.archived);
      } catch (error) {
        setLifecycleError(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const renderCollection = (
    collection: FeedbackCollection,
    reorder?: SidebarReorderBinding,
    place?: SidebarArrangedRowContext<TopLevelEntry>,
  ) => {
    const overflowCommands: MandibleCommand[] = [{
      id: 'briefing.copyLink',
      title: 'Copy link',
      label: `Copy link to ${collection.label}`,
      enabled: true,
      run: () => copyBriefingLink(collection.collectionId),
    }, lifecycleCommand({
      kind: 'briefing', id: collection.collectionId, label: collection.label, archived: collection.archivedAt != null,
    })];
    const selected = selectedCollectionId === collection.id;
    const unanswered = collection.unansweredDirectiveCount;
    const unansweredLabel = `${unanswered} unanswered directive${unanswered === 1 ? '' : 's'}`;
    return (
      <SidebarItemRow
        className="feedback-collection-row"
        label={collection.label}
        selectionLabel={`Select briefing ${collection.label}`}
        selectionDescription={unanswered > 0 ? unansweredLabel : 'No unanswered directives'}
        selected={selected}
        ariaCurrent={selected ? 'true' : undefined}
        onSelect={() => onSelect(collection)}
        badges={unanswered > 0 ? (
          <SidebarItemBadge className="feedback-collection-row__count" ariaLabel={unansweredLabel} tip={unansweredLabel}>
            {unanswered}
          </SidebarItemBadge>
        ) : undefined}
        actions={place ? place.actions(overflowCommands, `Briefing actions for ${collection.label}`) : (
          <SidebarItemOverflowMenu label={`Briefing actions for ${collection.label}`} commands={overflowCommands} />
        )}
        reorder={reorder}
        drag={place?.drag}
      />
    );
  };

  const briefingNode = (collection: FeedbackCollection): SidebarTreeNode => ({
    key: `briefing:${collection.id}`,
    id: `briefing:${collection.id}`,
    render: () => renderCollection(collection),
    select: () => onSelect(collection),
  });
  const nested = (top: TopLevelEntry): SidebarTreeNesting | undefined => {
    if (top.kind === 'bundle') {
      return { foldKey: `bundle:${top.entry.id}`, nodes: top.entry.members.map((member) => briefingNode(member.briefing)) };
    }
    if (top.kind !== 'group') return undefined;
    const { group, layout } = top.entry;
    return {
      foldKey: `group:${group.id}`,
      nodes: layout.map((entry, index): SidebarTreeNode => {
        if (entry.kind === 'briefing') return briefingNode(entry.briefing);
        const subgroupKey = briefingSubgroupKey(group.id, entry.name);
        const foldKey = `subgroup:${subgroupKey}`;
        return {
          key: foldKey,
          children: { foldKey, nodes: entry.briefings.map(briefingNode) },
          render: () => {
            const expanded = fold.expanded(foldKey);
            const props: SidebarGroupNodeHeaderProps = {
              id: `briefing-subgroup-${group.id}-${index}`,
              presentation: 'folder',
              label: entry.name,
              count: entry.briefings.length,
              countLabel: `${entry.briefings.length} Briefing${entry.briefings.length === 1 ? '' : 's'} in ${entry.name}`,
              countVisibility: 'interaction',
              expanded,
              onToggle: () => fold.toggle(foldKey),
              leadingIcon: <SidebarBriefingBundleIcon expanded={expanded} />,
            };
            return <div className={sidebarGroupNodeClassName(props)}><SidebarGroupNodeHeader {...props} /></div>;
          },
        };
      }),
    };
  };

  const renderTopLevel = (top: TopLevelEntry, place: SidebarArrangedRowContext<TopLevelEntry>) => {
    const reorderable = place.section.kind === 'rest';
    const pinned = place.pinned;
    const pinNodeAction = {
      label: `${pinned ? 'Unpin' : 'Pin'} ${topLevelLabel(top)}`,
      icon: <Icon name={pinned ? 'unpin' : 'pin'} size={14} />,
      onPress: () => arrangement.pins.toggle(top.id),
    };
    const nodeCategoryCommands = arrangement.categories.itemCommands(top.id);
    if (top.kind === 'briefing') {
      return renderCollection(top.entry, place.reorder ?? (reorderable ? topLevelReorder.binding(top.id) : undefined), place);
    }
    const props: SidebarGroupNodeHeaderProps = top.kind === 'group' ? (() => {
      const { group, projection, layout } = top.entry;
      const count = layout.reduce((total, entry) => total + (entry.kind === 'briefing' ? 1 : entry.briefings.length), 0);
      return {
        id: `briefing-group-${group.id}`,
        presentation: 'nested',
        className: 'feedback-collections-sidebar__group',
        label: group.name,
        expanded: fold.expanded(`group:${group.id}`),
        onToggle: () => fold.toggle(`group:${group.id}`),
        selection: {
          selected: selectedGroupId === group.id,
          label: `Open ${group.name} overview`,
          icon: <Icon name="info" size={14} />,
          onSelect: () => onSelectGroup?.(group),
        },
        headingDescription: `${count} Briefing${count === 1 ? '' : 's'} in ${projection.selectedUpdate ? 'selected proposed update' : 'current layout'}`,
        reorder: reorderable ? topLevelReorder.binding(top.id, { handleOnly: true }) : undefined,
        action: pinNodeAction,
        overflow: {
          label: `Briefing group actions for ${group.name}`,
          commands: [
            openGroupCommands.get(group.id)!,
            lifecycleCommand({ kind: 'group', id: group.id, label: group.name, archived: group.archivedAt != null }),
            ...nodeCategoryCommands,
          ],
        },
      };
    })() : (() => {
      const bundle = top.entry;
      const expanded = fold.expanded(`bundle:${bundle.id}`);
      return {
        id: `briefing-bundle-${bundle.id}`,
        presentation: 'folder',
        label: bundle.name,
        count: bundle.members.length,
        countLabel: `${bundle.members.length} Briefing${bundle.members.length === 1 ? '' : 's'} in ${bundle.name}`,
        countVisibility: 'interaction',
        expanded,
        onToggle: () => fold.toggle(`bundle:${bundle.id}`),
        leadingIcon: <SidebarBriefingBundleIcon expanded={expanded} />,
        reorder: place.reorder ?? (reorderable ? topLevelReorder.binding(top.id) : undefined),
        action: pinNodeAction,
        overflow: { label: `Actions for ${topLevelLabel(top)}`, commands: nodeCategoryCommands },
      };
    })();
    return <div className={sidebarGroupNodeClassName(props)}><SidebarGroupNodeHeader {...props} /></div>;
  };

  return (
    <ViewSidebar
      hidden={hidden}
      {...VIEW_SIDEBAR_GEOMETRY.briefing}
      ariaLabel="Briefings"
      className="feedback-collections-sidebar"
      header={(
        <>
        <SidebarSearchFilterHeader
          value={viewState.query}
          onValueChange={(value) => setViewState((current) => ({ ...current, query: value }))}
          placeholder="Search briefings"
          searchAriaLabel="Search briefings"
          clearAriaLabel="Clear briefing search"
          captureFindShortcut
          complete={briefingQuery.complete}
          filterTrigger={{
            ariaLabel: 'Briefing filters',
            title: 'Briefing filters',
            open: filterPanelOpen,
            count: entityFilterCount(briefingQuery, arrangement.sort),
            onToggle: () => setFilterPanelOpen((open) => !open),
          }}
          panel={filterPanelOpen ? {
            id: 'briefing-filter-panel',
            variant: 'popover',
            ariaLabel: 'Briefing filter controls',
            onDismiss: () => setFilterPanelOpen(false),
            children: (
              <EntityFilterMenu
                state={briefingQuery}
                query={viewState.query}
                onQueryChange={(value) => setViewState((current) => ({ ...current, query: value }))}
                groupBy={{ options: arrangement.groupByOptions, value: arrangement.groupBy, onChange: arrangement.setGroupBy }}
                sort={arrangement.sort}
              />
            ),
          } : undefined}
        />
        {lifecycleError ? (
          <DetailPaneNotice
            source="briefing:lifecycle"
            severity="error"
            density="compact"
            title="Archive or restore failed"
            testId="briefing-lifecycle-notice"
            actions={<button type="button" className="btn btn--ghost btn--sm" onClick={() => setLifecycleError(null)}>Dismiss</button>}
          >
            {lifecycleError}
          </DetailPaneNotice>
        ) : null}
        {copyFailure ? (
          <DetailPaneNotice
            source="briefing:copy-link"
            severity="error"
            density="compact"
            actions={<button type="button" className="btn btn--ghost btn--sm" onClick={() => setCopyFailure(null)}>Dismiss</button>}
          >
            {copyFailure}
          </DetailPaneNotice>
        ) : null}
        {sidebarOrder.notice ? (
          <DetailPaneNotice
            source="briefing:sidebar-order"
            severity="warning"
            density="compact"
            title="Sidebar order unavailable"
            testId="briefing-sidebar-order-notice"
            actions={<button type="button" className="btn btn--ghost btn--sm" onClick={() => { void sidebarOrder.reload(); }}>Retry</button>}
          >
            {sidebarOrder.notice}
          </DetailPaneNotice>
        ) : null}
        </>
      )}
      bodyClassName="feedback-collections-sidebar__body"
    >
      {!confirmedLoaded ? null : sections.length === 0 ? (
        <div className="feedback-collections-sidebar__list" data-testid="feedback-collections-sidebar">
          {topLevelReorder.assistive}
          <p className="feedback-collections-sidebar__empty" role="status">
            {collections.length === 0
              ? 'No Briefings have been reported yet.'
              : 'No Briefings match this search.'}
          </p>
        </div>
      ) : (
        <SidebarArrangedList
          ariaLabel="Briefings"
          testId="feedback-collections-sidebar"
          selectedId={selectedGroupId ? `group:${selectedGroupId}` : selectedCollectionId ? `briefing:${selectedCollectionId}` : null}
          onSelect={(top) => {
            if (top.kind === 'briefing') onSelect(top.entry);
          }}
          arrangement={orderedArrangement}
          fold={fold}
          nested={nested}
          renderRow={renderTopLevel}
        >
          {topLevelReorder.assistive}
        </SidebarArrangedList>
      )}
    </ViewSidebar>
  );
}
