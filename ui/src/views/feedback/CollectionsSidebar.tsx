import { NativeSelect } from '../../components/shared/NativeSelect';
import { FadeText } from '@window-shell/react/indicators';
import { type Dispatch, type ReactNode, type SetStateAction, useMemo, useState } from 'react';

import { ViewSidebar } from '../../components/ViewSidebar';
import { VIEW_SIDEBAR_GEOMETRY } from '../../view-sidebar-geometry';
import { SidebarSearchFilterHeader } from '../../components/shared/SidebarSearchFilterHeader';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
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
  filterFeedbackCollections,
  orderFeedbackCollections,
  type FeedbackCollection,
} from './collection-model';
import { briefingSubgroupKey, migrateBriefingFold, type BriefingCollectionViewState } from './collection-view-state';
import { useSidebarFold } from '../../components/shared/sidebar-fold';
import type { BriefingBundle, BriefingBundleLayoutEntry, BriefingGroup } from '../../api';
import { indexBriefingGroupBundleOwners, resolveBriefingGroupProjection } from './briefing-group-projection';
import { mergeSidebarSubsetOrder, reconcileSidebarOrder, type SidebarReorderBinding } from '../../components/shared/sidebar-order';
import { useSidebarReorder } from '../../hooks/useSidebarReorder';
import { Icon } from '../../components/icons/Icon';
import { SidebarArrangedList, SidebarGroupBySection, useSidebarArrangement } from '../../components/shared/SidebarArrangement';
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

/**
 * The Briefing declaration read through the sidebar's top-level entries: a group belongs to its members' projects and
 * a bundle to its members', and only a Briefing has the Briefing fields.
 */
const TOP_LEVEL_DECLARATION: Pick<EntityDeclaration<TopLevelEntry>, 'fields' | 'projects'> = {
  fields: BRIEFING_DECLARATION.fields.map((field) => ({
    ...field,
    value: (top: TopLevelEntry) => (top.kind === 'briefing'
      ? field.value(top.entry)
      : field.type === 'tags' ? [] : null),
  }) as EntityField<TopLevelEntry>),
  projects: (top) => top.kind === 'group'
    ? BRIEFING_GROUP_DECLARATION.projects(top.entry.group)
    : top.kind === 'bundle'
      ? [...new Set(top.entry.members.flatMap((member) => BRIEFING_DECLARATION.projects(member.briefing)))]
      : BRIEFING_DECLARATION.projects(top.entry),
};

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
  const filtered = useMemo(
    () => filterFeedbackCollections(collections, viewState.collectionSourceFilter),
    [collections, viewState.collectionSourceFilter],
  );
  const ordered = useMemo(() => orderFeedbackCollections(
    filtered,
    viewState.collectionSort,
  ), [
    filtered,
    viewState.collectionSort,
  ]);
  const filteredIds = useMemo(() => new Set(filtered.map((collection) => collection.id)), [filtered]);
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
  const lifecycleGroups = useMemo(() => groups.filter((group) => viewState.collectionLifecycle === 'all'
    || (viewState.collectionLifecycle === 'archived' ? group.archivedAt != null : group.archivedAt == null)),
  [groups, viewState.collectionLifecycle]);
  const visibleBundles = useMemo(() => viewState.collectionLifecycle === 'archived' ? [] : bundles.filter((bundle) => !groupedBundleIds.has(bundle.id)).map((bundle) => ({
    ...bundle,
    members: bundle.members.filter((member) => filteredIds.has(member.briefing.id)),
  })).filter((bundle) => bundle.members.length > 0), [
    bundles,
    filteredIds,
    groupedBundleIds,
    viewState.collectionSourceFilter,
    viewState.collectionLifecycle,
  ]);
  const visibleGroups = useMemo(() => lifecycleGroups.map((group) => {
    const projection = resolveBriefingGroupProjection(
      group,
      viewState.selectedGroupUpdateIds[group.id],
      groupBundleOwners,
    );
    const { layoutSource } = projection;
    const groupMatches = group.name.toLocaleLowerCase().includes(viewState.collectionSourceFilter.trim().toLocaleLowerCase());
    type SidebarEntry = Exclude<BriefingBundleLayoutEntry, { kind: 'tracked' }>;
    const layout = (layoutSource?.layout ?? []).flatMap((entry): SidebarEntry[] => {
      if (entry.kind === 'briefing') {
        return groupMatches || filteredIds.has(entry.briefing.id) ? [entry] : [];
      }
      if (entry.kind === 'tracked') return [];
      const briefings = groupMatches
        ? entry.briefings
        : entry.briefings.filter((briefing) => filteredIds.has(briefing.id));
      return briefings.length > 0 ? [{ ...entry, briefings }] : [];
    });
    return { group, projection, layout, groupMatches };
  }).filter((entry) => entry.layout.length > 0), [
    lifecycleGroups,
    filteredIds,
    viewState.collectionSourceFilter,
    viewState.selectedGroupUpdateIds,
    groupBundleOwners,
  ]);
  const unbundled = useMemo(() => viewState.collectionLifecycle === 'archived' ? []
    : ordered.filter((collection) => !containedBriefingIds.has(collection.id)),
  [ordered, containedBriefingIds, viewState.collectionLifecycle]);
  const canonicalTopLevel = useMemo(() => [
    ...visibleGroups.map((entry) => ({ kind: 'group' as const, id: `group:${entry.group.id}`, entry })),
    ...visibleBundles.map((entry) => ({ kind: 'bundle' as const, id: `bundle:${entry.id}`, entry })),
    ...unbundled.map((entry) => ({ kind: 'briefing' as const, id: `briefing:${entry.id}`, entry })),
  ], [unbundled, visibleBundles, visibleGroups]);
  const searching = Boolean(viewState.collectionSourceFilter.trim());
  const fold = useSidebarFold('briefing', searching, migrateBriefingFold);
  const arrangement = useSidebarArrangement<TopLevelEntry>({
    view: 'briefings',
    declaration: TOP_LEVEL_DECLARATION,
    rows: canonicalTopLevel,
    getId: topLevelId,
    projectLabel: useProjectLabels(),
    rowLabel: topLevelLabel,
    searching,
  });
  const sidebarOrder = arrangement.order;
  const sections = useMemo(() => arrangement.sections.map((section) => {
    if (viewState.collectionSort !== 'activity') return section;
    const byId = new Map(section.rows.map((entry) => [entry.id, entry]));
    const rows = reconcileSidebarOrder(section.rows.map((entry) => entry.id), sidebarOrder.value.briefingTopLevelIds)
      .flatMap((id) => byId.get(id) ?? []);
    return { ...section, rows };
  }), [arrangement.sections, sidebarOrder.value.briefingTopLevelIds, viewState.collectionSort]);
  const orderedArrangement = { ...arrangement, sections };
  const rest = sections.find((section) => section.kind === 'rest')?.rows ?? [];
  const topLevelReorder = useSidebarReorder({
    ids: rest.map((entry) => entry.id),
    disabled: !sidebarOrder.ready || searching
      || viewState.collectionLifecycle !== 'active' || viewState.collectionSort !== 'activity',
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
  const activeFilterCount = Number(viewState.collectionSort !== 'activity')
    + Number(viewState.collectionLifecycle !== 'active');

  const copyBriefingLink = (briefingId: string) => {
    const target = new URL(appPath({ kind: 'entity', entity: 'briefing', ref: shortRouteId(briefingId) }), window.location.origin).href;
    navigator.clipboard?.writeText(target).catch(() => {});
  };

  const renderCollection = (occurrence: BriefingSidebarOccurrence, reorder?: SidebarReorderBinding, pinAction?: ReactNode) => {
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
    }];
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
          actions={(
            <>
              {pinAction}
              <SidebarItemOverflowMenu
                label={`Briefing actions for ${collection.label}`}
                commands={overflowCommands}
              />
            </>
          )}
          reorder={reorder}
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
          value={viewState.collectionSourceFilter}
          onValueChange={(value) => setViewState((current) => ({
            ...current,
            collectionSourceFilter: value,
          }))}
          placeholder="Search briefings"
          searchAriaLabel="Search briefings"
          clearAriaLabel="Clear briefing search"
          captureFindShortcut
          filterTrigger={{
            ariaLabel: 'Briefing filters',
            title: 'Briefing filters',
            open: filterPanelOpen,
            active: activeFilterCount > 0,
            count: activeFilterCount,
            onToggle: () => setFilterPanelOpen((open) => !open),
          }}
          summarySlot={activeFilterCount > 0 ? (
            <>
              {viewState.collectionSort === 'name' ? <FadeText>By name</FadeText> : null}
              {viewState.collectionSort === 'unanswered-count' ? <FadeText>Needs response</FadeText> : null}
              {viewState.collectionLifecycle === 'all' ? <FadeText>All</FadeText> : null}
              {viewState.collectionLifecycle === 'archived' ? <FadeText>Archived</FadeText> : null}
            </>
          ) : undefined}
          panel={filterPanelOpen ? {
            id: 'briefing-filter-panel',
            variant: 'popover',
            ariaLabel: 'Briefing filter controls',
            onDismiss: () => setFilterPanelOpen(false),
            children: (
              <>
                <div className="sidebar-search-filter__section">
                  <label className="sidebar-search-filter__label" htmlFor="briefing-lifecycle">Collection</label>
                  <NativeSelect
                    id="briefing-lifecycle"
                    aria-label="Briefing collection lifecycle"
                    value={viewState.collectionLifecycle}
                    onChange={(event) => {
                      const collectionLifecycle = event.currentTarget.value as BriefingCollectionViewState['collectionLifecycle'];
                      setViewState((current) => ({ ...current, collectionLifecycle }));
                    }}
                  >
                    <option value="active">Active</option>
                    <option value="all">All</option>
                    <option value="archived">Archived</option>
                  </NativeSelect>
                </div>
                <div className="sidebar-search-filter__section">
                  <label className="sidebar-search-filter__label" htmlFor="briefing-sort">Sort</label>
                  <NativeSelect
                    id="briefing-sort"
                    aria-label="Sort briefings"
                    value={viewState.collectionSort}
                    onChange={(event) => {
                      const collectionSort = event.currentTarget.value as BriefingCollectionViewState['collectionSort'];
                      setViewState((current) => ({ ...current, collectionSort }));
                    }}
                  >
                    <option value="activity">Recent activity</option>
                    <option value="name">Name</option>
                    <option value="unanswered-count">Needs response</option>
                  </NativeSelect>
                </div>
                <SidebarGroupBySection options={arrangement.groupByOptions} value={arrangement.groupBy} onChange={arrangement.setGroupBy} />
              </>
            ),
          } : undefined}
        />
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
        {!confirmedLoaded ? null : visibleGroups.length === 0 && visibleBundles.length === 0 && unbundled.length === 0 ? (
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
                    place.pinAction,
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
