import { type Dispatch, type SetStateAction, useMemo, useState } from 'react';

import { ViewSidebar } from '../../components/ViewSidebar';
import { VIEW_SIDEBAR_GEOMETRY } from '../../view-sidebar-geometry';
import { SidebarSearchFilterHeader } from '../../components/shared/SidebarSearchFilterHeader';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { copyText } from '../../components/shared/DetailHeaderIdentity';
import { SidebarBriefingBundleIcon, SidebarGroupNode } from '../../components/shared/SidebarGroupNode';
import {
  SidebarItemBadge,
  SidebarItemOverflowMenu,
  SidebarItemRow,
} from '../../components/shared/SidebarItemRow';
import type { MandibleCommand } from '../../commands';
import { useSidebarListNavigation } from '../../hooks/useSidebarListNavigation';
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

type BriefingSidebarOccurrence = {
  key: string;
  collection: FeedbackCollection;
};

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
  const bundleExpanded = (bundleId: string) => fold.expanded(`bundle:${bundleId}`);
  const groupExpanded = (groupId: string) => fold.expanded(`group:${groupId}`);
  const subgroupExpanded = (subgroupKey: string) => fold.expanded(`subgroup:${subgroupKey}`);
  const leafRows = (top: TopLevelEntry, prefix: string): BriefingSidebarOccurrence[] => top.kind === 'group'
    ? (() => { const { group, projection, layout } = top.entry; return groupExpanded(group.id)
      ? layout.flatMap((entry, index) => entry.kind === 'briefing'
        ? [{ key: `${prefix}group:${projection.ownerGroupId}:${projection.layoutSource?.id ?? 'empty'}:${index}:${entry.briefing.id}`, collection: entry.briefing }]
        : !subgroupExpanded(briefingSubgroupKey(group.id, entry.name))
          ? []
          : entry.briefings.map((briefing) => ({ key: `${prefix}group:${projection.ownerGroupId}:${projection.layoutSource?.id ?? 'empty'}:${index}:${briefing.id}`, collection: briefing })))
      : []; })()
    : top.kind === 'bundle'
      ? (bundleExpanded(top.entry.id)
        ? top.entry.members.map((member) => ({ key: `${prefix}bundle:${top.entry.id}:${member.briefing.id}`, collection: member.briefing }))
        : [])
      : [{ key: `${prefix}briefing:${top.entry.id}`, collection: top.entry }];
  const navigationRows = useMemo(() => sections
    .filter((section) => section.kind === 'rest' || fold.expanded(section.key))
    .flatMap((section) => section.rows.flatMap((top) => leafRows(top, `${section.key}/`))),
  [sections, fold]);
  const selectedNavigationKey = navigationRows.find((row) => row.collection.id === selectedCollectionId)?.key ?? null;
  const listNavigation = useSidebarListNavigation({
    items: navigationRows,
    getKey: (row) => row.key,
    selectedKey: selectedNavigationKey,
    onSelect: (row) => onSelect(row.collection),
  });
  const navigationIndex = new Map(navigationRows.map((row, index) => [row.key, index]));

  const copyBriefingLink = (briefingId: string) => {
    const target = new URL(appPath({ kind: 'entity', entity: 'briefing', ref: shortRouteId(briefingId) }), window.location.origin).href;
    copyText(target).then(
      () => setCopyFailure(null),
      (error: unknown) => setCopyFailure(`Copy link failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  };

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
    occurrence: BriefingSidebarOccurrence,
    reorder?: SidebarReorderBinding,
    place?: SidebarArrangedRowContext<TopLevelEntry>,
  ) => {
    const collection = occurrence.collection;
    const navigation = listNavigation.getItemNavigationProps(
      occurrence,
      navigationIndex.get(occurrence.key) ?? 0,
    );
    const overflowCommands: MandibleCommand[] = [{
      id: 'briefing.copyLink',
      title: 'Copy link',
      label: `Copy link to ${collection.label}`,
      enabled: true,
      run: () => copyBriefingLink(collection.collectionId),
    }, lifecycleCommand({
      kind: 'briefing', id: collection.collectionId, label: collection.label, archived: collection.archivedAt != null,
    })];
    return (
      <li
        key={occurrence.key}
        className="feedback-collection-row"
      >
        <SidebarItemRow
          tabIndex={navigation.tabIndex}
          selectRef={navigation.ref}
          label={collection.label}
          selectionLabel={`Select briefing ${collection.label}`}
          selectionDescription={collection.unansweredDirectiveCount > 0
            ? `${collection.unansweredDirectiveCount} unanswered directive${collection.unansweredDirectiveCount === 1 ? '' : 's'}`
            : 'No unanswered directives'}
          selected={selectedCollectionId === collection.id}
          trailingReveal="interaction"
          ariaCurrent={navigation['aria-current']}
          onKeyDown={navigation.onKeyDown}
          onSelect={() => onSelect(collection)}
          badges={collection.unansweredDirectiveCount > 0 ? (
            <SidebarItemBadge
              className="feedback-collection-row__count"
              ariaLabel={`${collection.unansweredDirectiveCount} unanswered directive${collection.unansweredDirectiveCount === 1 ? '' : 's'}`}
              tip={`${collection.unansweredDirectiveCount} unanswered directive${collection.unansweredDirectiveCount === 1 ? '' : 's'}`}
            >
              {collection.unansweredDirectiveCount}
            </SidebarItemBadge>
          ) : undefined}
          actions={place ? place.actions(overflowCommands, `Briefing actions for ${collection.label}`) : (
            <SidebarItemOverflowMenu
              label={`Briefing actions for ${collection.label}`}
              commands={overflowCommands}
            />
          )}
          reorder={reorder}
          drag={place?.drag}
        />
      </li>
    );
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
      <div data-testid="feedback-collections-sidebar">
        {topLevelReorder.assistive}
        {!confirmedLoaded ? null : sections.length === 0 ? (
          <div className="feedback-collections-sidebar__list">
            <p className="feedback-collections-sidebar__empty" role="status">
              {collections.length === 0
                ? 'No Briefings have been reported yet.'
                : 'No Briefings match this search.'}
            </p>
          </div>
        ) : (
          <>
            <SidebarArrangedList
              selectedId={selectedGroupId ?? selectedCollectionId}
              arrangement={orderedArrangement}
              fold={fold}
              restAttributes={topLevelReorder.list}
              renderRow={(top, place) => {
              const prefix = `${place.section.key}/`;
              const reorderable = place.section.kind === 'rest';
              const pinned = place.pinned;
              const pinNodeAction = {
                label: `${pinned ? 'Unpin' : 'Pin'} ${topLevelLabel(top)}`,
                icon: <Icon name={pinned ? 'unpin' : 'pin'} size={14} />,
                onPress: () => arrangement.pins.toggle(top.id),
              };
              const nodeCategoryCommands = arrangement.categories.itemCommands(top.id);
              if (top.kind === 'group') {
              const { group, projection, layout } = top.entry;
              const expanded = groupExpanded(group.id);
              const count = layout.reduce((total, entry) => total + (entry.kind === 'briefing' ? 1 : entry.briefings.length), 0);
              return (
                <SidebarGroupNode
                  key={place.key}
                  id={`briefing-group-${group.id}`}
                  derived
                  presentation="nested"
                  className="feedback-collections-sidebar__group"
                  bodyClassName="feedback-collections-sidebar__group-layout"
                  label={group.name}
                  count={undefined}
                  expanded={expanded}
                  onToggle={() => fold.toggle(`group:${group.id}`)}
                  selection={{
                    selected: selectedGroupId === group.id,
                    label: `Select Briefing group ${group.name}`,
                    onSelect: () => onSelectGroup?.(group),
                  }}
                  headingDescription={`${count} Briefing${count === 1 ? '' : 's'} in ${projection.selectedUpdate ? 'selected proposed update' : 'current layout'}`}
                  reorder={reorderable ? topLevelReorder.binding(top.id, { handleOnly: true }) : undefined}
                  action={pinNodeAction}
                  overflow={{
                    label: `Briefing group actions for ${group.name}`,
                    commands: [
                      lifecycleCommand({ kind: 'group', id: group.id, label: group.name, archived: group.archivedAt != null }),
                      ...nodeCategoryCommands,
                    ],
                  }}
                >
                  {layout.map((entry, index) => {
                    if (entry.kind === 'briefing') {
                      return (
                        <ul
                          className="feedback-collections-sidebar__list"
                          key={`${prefix}briefing:${projection.ownerGroupId}:${projection.layoutSource?.id ?? 'empty'}:${index}:${entry.briefing.id}`}
                        >
                          {renderCollection(
                            { key: `${prefix}group:${projection.ownerGroupId}:${projection.layoutSource?.id ?? 'empty'}:${index}:${entry.briefing.id}`, collection: entry.briefing },
                          )}
                        </ul>
                      );
                    }
                    const subgroupKey = briefingSubgroupKey(group.id, entry.name);
                    const expanded = subgroupExpanded(subgroupKey);
                    return (
                      <SidebarGroupNode
                        key={`subgroup:${subgroupKey}`}
                        id={`briefing-subgroup-${group.id}-${index}`}
                  derived
                        presentation="folder"
                        bodyAs="ul"
                        bodyClassName="feedback-collections-sidebar__list"
                        label={entry.name}
                        count={entry.briefings.length}
                        countLabel={`${entry.briefings.length} Briefing${entry.briefings.length === 1 ? '' : 's'} in ${entry.name}`}
                        countVisibility="interaction"
                        expanded={expanded}
                        onToggle={() => fold.toggle(`subgroup:${subgroupKey}`)}
                        leadingIcon={<SidebarBriefingBundleIcon expanded={expanded} />}
                      >
                        {entry.briefings.map((briefing) => renderCollection(
                          { key: `${prefix}group:${projection.ownerGroupId}:${projection.layoutSource?.id ?? 'empty'}:${index}:${briefing.id}`, collection: briefing },
                        ))}
                      </SidebarGroupNode>
                    );
                  })}
                </SidebarGroupNode>
              );
              }
              if (top.kind === 'bundle') {
              const bundle = top.entry;
              const expanded = bundleExpanded(bundle.id);
              return (
                <SidebarGroupNode
                  key={place.key}
                  id={`briefing-bundle-${bundle.id}`}
                  derived
                  presentation="folder"
                  bodyAs="ul"
                  bodyClassName="feedback-collections-sidebar__list"
                  label={bundle.name}
                  count={bundle.members.length}
                  countLabel={`${bundle.members.length} Briefing${bundle.members.length === 1 ? '' : 's'} in ${bundle.name}`}
                  countVisibility="interaction"
                  expanded={expanded}
                  onToggle={() => fold.toggle(`bundle:${bundle.id}`)}
                  leadingIcon={<SidebarBriefingBundleIcon expanded={expanded} />}
                  reorder={place.reorder ?? (reorderable ? topLevelReorder.binding(top.id) : undefined)}
                  action={pinNodeAction}
                  overflow={{ label: `Actions for ${topLevelLabel(top)}`, commands: nodeCategoryCommands }}
                >
                  {bundle.members.map((member) => renderCollection(
                    { key: `${prefix}bundle:${bundle.id}:${member.briefing.id}`, collection: member.briefing },
                  ))}
                </SidebarGroupNode>
              );
              }
              return (
                <ul className="feedback-collections-sidebar__list" key={place.key}>
                  {renderCollection(
                    { key: `${prefix}${top.id}`, collection: top.entry },
                    place.reorder ?? (reorderable ? topLevelReorder.binding(top.id) : undefined),
                    place,
                  )}
                </ul>
              );
              }}
            />
          </>
        )}
      </div>
    </ViewSidebar>
  );
}
