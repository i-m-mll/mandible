import type { TaggedRow } from '../../../../src/tags/tag';
import { tagsCommand } from '../../components/shared/EntityTagsEditor';
import { acquireSharedSse } from '../../sse-shared';
import { TAG_UPDATED_SSE, tagEventKinds } from '../../query/tags';
import { NativeSelect } from '../../components/shared/NativeSelect';
import { Icon } from '../../components/icons/Icon';
// SpacesSidebar — the Spaces home interaction sidebar (umbrella de56ffa,
// child 6a4a69a).
//
// This is the cohesive entry point for the Spaces tab. It renders into the
// shared view-sidebar container (the `app-layout--view-sidebar-open` contract;
// see SpacesViewShell). Top-to-bottom it provides:
//   - a FIXED header row (outside the scroll region): a live search filter
//     input + the shared advanced filter/sort menu.
//   - a SCROLLING region: a leading New space action, then the shared sidebar
//     arrangement: Pinned, the Group-by nodes (foldable, drag-reorderable
//     project nodes, each with its own contextual create action), then the
//     spaces with no project.
//
// Create flow: each creation action opens the same typed create modal. Compatible types can opt
// into opening the seed dialog after creation. On success the new space is
// selected by navigating the URL hash (the single source of truth for selection).
//
// Per the project Dataful UX State rule:
//   - SELECTION is URL-canonical (driven from the `selectedSpaceId` prop, never
//     a separate local selection state).
//   - COLLAPSE state is browser-local view state. Pins and the project order are
//     the per-user sidebar order shared by every view. Backend refreshes
//     reconcile data without resetting them.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouteLoad } from '../../app-shell';

import {
  listSpacesGrouped,
  listProjectsForPicker,
  createSpace,
  type Space,
  type SpaceGroup,
  type ProjectPickerItem,
  type SpaceRenderer,
} from '../../api';
import { SpaceSeedDialog } from './SpaceSeedDialog';
import type { SeedSpaceResult } from '../../api';
import { ViewSidebar } from '../../components/ViewSidebar';
import { VIEW_SIDEBAR_GEOMETRY } from '../../view-sidebar-geometry';
import { SidebarSearchFilterHeader } from '../../components/shared/SidebarSearchFilterHeader';
import { DetailPaneNotice } from '../../components/shared/DetailPaneNotice';
import { SidebarItemRow, SidebarLeadingActionRow } from '../../components/shared/SidebarItemRow';
import { useSidebarFold, type SidebarFoldState } from '../../components/shared/sidebar-fold';
import {
  SidebarArrangedList,
  type SidebarArrangedRowContext,
  storedSidebarGroupBy,
  storedSidebarSort,
  useSidebarArrangement,
} from '../../components/shared/SidebarArrangement';
import { EntityFilterMenu, entityFilterCount, useEntityQuery } from '../../components/shared/EntityFilterMenu';
import { matchesEntityFilter } from '../../query/entity-filter';
import { sortEntityRows } from '../../query/entity-sort';
import { SPACE_DECLARATION } from '../../types/entity-metadata';
import { arrangeSidebarItems, firstSidebarRow, readSidebarViewOrder, sidebarGroupByOptions } from '../../components/shared/sidebar-arrangement';
import { reconcileOrderedPinIds } from '../../components/shared/orderedPins';
import { getSidebarOrderPreference, type SidebarOrderPreferenceValue } from '../../api';

import { SpaceTypeIndicator, spaceTypeLabel } from './SpaceTypeIndicator';
import './SpacesSidebar.css';

const LEGACY_COLLAPSE_STORAGE_KEY = 'spaces-tree:collapsed';
/** Where Spaces kept its own project order before the shared one; carried into the shared order once. */
const LEGACY_ORDER_STORAGE_KEY = 'spaces-tree:project-order';
const GROUPS_CACHE_KEY = 'spaces-tree:groups:v1';

const spaceProjects = (space: Space): readonly string[] => (space.project_id ? [space.project_id] : []);
const spaceId = (space: Space): string => space.id;
const SPACE_GROUP_BY_OPTIONS = sidebarGroupByOptions(SPACE_DECLARATION);

type SpacesSidebarProps = {
  /** Hide the whole sidebar (the shared view-sidebar toggle). */
  hidden?: boolean;
  /** Reconcile route selection only while the owning Spaces view is active. */
  selectionActive?: boolean;
  /** Currently selected space id (URL-canonical), or null. */
  selectedSpaceId?: string | null;
  /**
   * Navigate to open a space. Normal sidebar opens omit `renderer=` so the
   * selected Space's primary type resolves in the shell; explicit legacy
   * renderer links are owned by the route, not sidebar row clicks.
   */
  onSelectSpace: (args: {
    projectId: string | null;
    projectKey?: string | null;
    spaceId: string;
    renderer?: string | null;
  }) => void;
  /**
   * Injected loader (defaults to the real grouped read). Lets tests supply a
   * deterministic grouping without a daemon.
   */
  loadGroups?: () => Promise<SpaceGroup[]>;
  /** Injected create helper (defaults to the real `createSpace`). */
  createSpaceFn?: typeof createSpace;
  /**
   * Injected project-list loader for the space-creation project picker (issue
   * 6fdd924). Defaults to the real registry read; tests can supply a stub.
   */
  loadProjectsFn?: () => Promise<ProjectPickerItem[]>;
  /** Refresh nonce: bump to force a re-read after an external mutation. */
  refreshToken?: number;
  /** Notify the shell when grouped state already knows the selected Space. */
  onSelectedSpaceResolved?: (space: Space) => void;
  /** Reports how many Spaces exist, each time a read of the list completes. */
  onListed?: (spaceCount: number) => void;
};

type CreateTarget =
  | { kind: 'project'; projectId: string; projectKey: string | null; projectName: string }
  | { kind: 'top-level' };

type CreateMode = 'create' | 'seed';

type CreatePopover = {
  target: CreateTarget;
  mode: CreateMode;
  /** Space id created for the seed path (so SpaceSeedDialog can mount). */
  seedSpaceId?: string;
  seedProjectId?: string | null;
  seedProjectKey?: string | null;
};

const SPACE_TYPE_OPTIONS: readonly SpaceRenderer[] = ['canvas', 'document', 'board', 'collection'];
const SEED_COMPATIBLE_RENDERERS = new Set<SpaceRenderer>(['canvas', 'collection']);

function canSeedRenderer(renderer: SpaceRenderer): boolean {
  return SEED_COMPATIBLE_RENDERERS.has(renderer);
}

/** The fold state Spaces kept before the shared fold mechanism: project key to folded. */
function migrateSpacesFold(): SidebarFoldState {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(LEGACY_COLLAPSE_STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')
      .map(([key, folded]) => [`project:${key}`, !folded]));
  } catch {
    return {};
  }
}

function takeLegacyOrder(): string[] {
  try {
    const raw = localStorage.getItem(LEGACY_ORDER_STORAGE_KEY);
    if (raw === null) return [];
    localStorage.removeItem(LEGACY_ORDER_STORAGE_KEY);
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
  } catch {
    return [];
  }
}


function isSpaceGroupArray(value: unknown): value is SpaceGroup[] {
  return Array.isArray(value) && value.every((group) => {
    if (!group || typeof group !== 'object') return false;
    const candidate = group as Partial<SpaceGroup>;
    return Array.isArray(candidate.spaces);
  });
}

function loadCachedGroups(): SpaceGroup[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(GROUPS_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return isSpaceGroupArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The browser-local copy the sidebar paints from before its grouped read answers. */
export function persistGroups(groups: SpaceGroup[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(GROUPS_CACHE_KEY, JSON.stringify(groups));
  } catch {
    // best-effort view cache
  }
}

function projectNames(groups: readonly SpaceGroup[]): Map<string, string> {
  return new Map(groups.flatMap((group) => (
    group.project_id ? [[group.project_id, group.project_name ?? 'Project'] as const] : []
  )));
}

/** The space the sidebar lists first, which Spaces opens when nothing else is selected. */
export function defaultInitialSpaceId(
  groups: readonly SpaceGroup[],
  order: SidebarOrderPreferenceValue | null,
): string | null {
  const names = projectNames(groups);
  const groupBy = storedSidebarGroupBy('spaces', SPACE_GROUP_BY_OPTIONS);
  return firstSidebarRow(arrangeSidebarItems({
    rows: sortEntityRows(SPACE_DECLARATION, storedSidebarSort('spaces', SPACE_DECLARATION, order), groups.flatMap((group) => group.spaces)),
    getId: spaceId,
    pinnedIds: order?.pins.spaces ?? [],
    groupBy,
    groupOrder: groupBy === 'none' ? null : readSidebarViewOrder(SPACE_DECLARATION, order?.sorts.spaces).groups[groupBy] ?? null,
    projects: spaceProjects,
    projectOrder: order?.projectOrder ?? [],
    projectLabel: (id) => names.get(id) ?? id,
  }))?.id ?? null;
}

/** The sidebar order Spaces warms with, read before its view mounts. */
export function readSpacesSidebarOrder(): Promise<SidebarOrderPreferenceValue | null> {
  return getSidebarOrderPreference({ warm: true }).then((preference) => preference.value, () => null);
}

export function SpacesSidebar({
  hidden = false,
  selectionActive = true,
  selectedSpaceId = null,
  onSelectSpace,
  loadGroups = listSpacesGrouped,
  createSpaceFn = createSpace,
  loadProjectsFn = listProjectsForPicker,
  refreshToken,
  onSelectedSpaceResolved,
  onListed,
}: SpacesSidebarProps): JSX.Element | null {
  const [groups, setGroups] = useState<SpaceGroup[]>(() => loadCachedGroups());
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [popover, setPopover] = useState<CreatePopover | null>(null);
  const [blankTitle, setBlankTitle] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createRenderer, setCreateRenderer] = useState<SpaceRenderer>('canvas');
  const [seedAfterCreate, setSeedAfterCreate] = useState(false);
  const [internalRefresh, setInternalRefresh] = useState(0);
  // Project picker for the "top-level" create chooser (issue 6fdd924). Loaded
  // lazily from the registry when the chooser opens so projects with zero spaces
  // are still enumerable. `chooserProjectId === null` means "top-level (no project)".
  const [chooserProjects, setChooserProjects] = useState<ProjectPickerItem[]>([]);
  const [chooserProjectId, setChooserProjectId] = useState<string | null>(null);
  const chooserProjectKeyRef = useRef<string | null>(null);

  const containerRef = useRef<HTMLElement>(null);
  const lastFallbackSelectionRef = useRef<string | null>(null);

  // --- data load (grouped read) ---
  useRouteLoad((registerInitialRouteLoad) => {
    let active = true;
    setLoadError(null);
    const initialLoad = loadGroups()
      .then((next) => {
        if (active) {
          setGroups(next);
          persistGroups(next);
          setLoaded(true);
        }
      })
      .catch((error: unknown) => {
        if (active) setLoadError(error instanceof Error ? error.message : String(error));
      });
    registerInitialRouteLoad(initialLoad);
    return () => {
      active = false;
    };
  }, [internalRefresh, loadGroups, refreshToken]);

  const refresh = useCallback(() => setInternalRefresh((n) => n + 1), []);

  useEffect(() => {
    const client = acquireSharedSse();
    client.on(TAG_UPDATED_SSE, (payload) => {
      if (tagEventKinds(payload.data).includes('space')) refresh();
    });
    client.connect();
    return () => client.close();
  }, [refresh]);

  const spaceCount = groups.reduce((total, group) => total + group.spaces.length, 0);
  useEffect(() => {
    if (loaded) onListed?.(spaceCount);
  }, [loaded, onListed, spaceCount]);

  useEffect(() => {
    if (!selectedSpaceId || !onSelectedSpaceResolved) return;
    for (const group of groups) {
      for (const space of group.spaces) {
        if (space.id === selectedSpaceId) {
          onSelectedSpaceResolved(space);
          return;
        }
      }
    }
  }, [groups, selectedSpaceId, onSelectedSpaceResolved]);

  // --- close create popover on outside pointer / Escape ---
  useEffect(() => {
    if (!popover) return undefined;
    const onPointer = (event: PointerEvent) => {
      const node = containerRef.current;
      if (!node || node.contains(event.target as Node)) return;
      setPopover(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPopover(null);
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [popover]);

  const names = useMemo(() => projectNames(groups), [groups]);
  const projectLabel = useCallback((id: string) => names.get(id) ?? id, [names]);
  const allSpaces = useMemo(() => groups.flatMap((group) => group.spaces), [groups]);
  const spaceQuery = useEntityQuery(SPACE_DECLARATION, filter, allSpaces, projectLabel, setFilter);
  const needle = spaceQuery.filter.text.trim().toLowerCase();
  const fold = useSidebarFold('spaces', Boolean(needle), migrateSpacesFold);
  const visibleSpaces = useMemo(() => {
    const fieldsOnly = { ...spaceQuery.filter, text: '' };
    return groups.flatMap((group) => {
      // A project's spaces all stay visible when its name matches the search text.
      const projectMatches = Boolean(needle) && (group.project_name ?? '').toLowerCase().includes(needle);
      return group.spaces.filter((space) => matchesEntityFilter(spaceQuery.model, fieldsOnly, space)
        && (!needle || projectMatches || space.title.toLowerCase().includes(needle)));
    });
  }, [groups, needle, spaceQuery.filter, spaceQuery.model]);
  const arrangement = useSidebarArrangement<Space & TaggedRow>({
    view: 'spaces',
    declaration: SPACE_DECLARATION,
    rows: visibleSpaces,
    getId: spaceId,
    projects: spaceProjects,
    projectLabel,
    rowLabel: (space) => space.title || 'Untitled space',
    searching: Boolean(needle),
    filtered: Boolean(needle) || spaceQuery.constrained > 0,
  });

  const { ready: orderReady, patch: patchOrder } = arrangement.order;
  useEffect(() => {
    if (!orderReady) return;
    const legacy = takeLegacyOrder();
    if (legacy.length === 0) return;
    patchOrder((current) => ({ ...current, projectOrder: reconcileOrderedPinIds(current.projectOrder, legacy) }));
  }, [orderReady, patchOrder]);

  const firstSpace = firstSidebarRow(arrangement.sections) ?? null;
  useEffect(() => {
    if (!loaded || !selectionActive) return;
    if (selectedSpaceId) {
      lastFallbackSelectionRef.current = null;
      return;
    }
    if (!firstSpace || needle) return;
    if (lastFallbackSelectionRef.current === firstSpace.id) return;
    lastFallbackSelectionRef.current = firstSpace.id;
    onSelectSpace({
      projectId: firstSpace.project_id,
      projectKey: groups.find((group) => group.project_id === firstSpace.project_id)?.project_key ?? null,
      spaceId: firstSpace.id,
      renderer: null,
    });
  }, [firstSpace, groups, loaded, needle, onSelectSpace, selectedSpaceId, selectionActive]);


  // --- create affordance ---
  const openChooser = useCallback(
    (target: CreateTarget) => {
      setBlankTitle('');
      setCreateError(null);
      setChooserProjectId(null);
      chooserProjectKeyRef.current = null;
      setCreateRenderer('canvas');
      setSeedAfterCreate(false);
      setPopover({ target, mode: 'create' });
      // For the top-level kind, eagerly load projects from the registry so the
      // user can pick a project for their first space in that project (issue
      // 6fdd924). Project-scoped buttons don't need the picker.
      if (target.kind === 'top-level') {
        loadProjectsFn()
          .then(setChooserProjects)
          .catch(() => setChooserProjects([]));
      }
    },
    [loadProjectsFn],
  );

  const doCreate = useCallback(
    async (target: CreateTarget, title: string, renderer: SpaceRenderer, shouldSeed: boolean) => {
      const trimmed = title.trim();
      if (!trimmed || creating) return;
      setCreating(true);
      setCreateError(null);
      try {
        // For the top-level chooser, respect the user's project selection from the
        // registry picker. A null chooserProjectId means "create as top-level".
        const projectId =
          target.kind === 'project' ? target.projectId : chooserProjectId;
        const projectKey = target.kind === 'project'
          ? target.projectKey
          : chooserProjectKeyRef.current;
        const space = await createSpaceFn({ project_id: projectId, title: trimmed, default_renderer: renderer });
        if (shouldSeed && canSeedRenderer(renderer)) {
          setPopover({
            target,
            mode: 'seed',
            seedSpaceId: space.id,
            seedProjectId: space.project_id,
            seedProjectKey: projectKey,
          });
        } else {
          setPopover(null);
          refresh();
          onSelectSpace({
            projectId: space.project_id,
            projectKey,
            spaceId: space.id,
            renderer: null,
          });
        }
      } catch (error: unknown) {
        setCreateError(error instanceof Error ? error.message : String(error));
      } finally {
        setCreating(false);
      }
    },
    [creating, createSpaceFn, chooserProjectId, refresh, onSelectSpace],
  );

  const handleSeeded = useCallback(
    (_result: SeedSpaceResult) => {
      const current = popover;
      setPopover(null);
      refresh();
      if (current?.seedSpaceId) {
        onSelectSpace({
          projectId: current.seedProjectId ?? null,
          projectKey: current.seedProjectKey ?? null,
          spaceId: current.seedSpaceId,
          renderer: null,
        });
      }
    },
    [popover, refresh, onSelectSpace],
  );

  const handleSeedClose = useCallback(() => {
    // The empty space already exists; just dismiss + refresh so it appears.
    setPopover(null);
    refresh();
  }, [refresh]);

  const selectSpace = (space: Space) => onSelectSpace({
    projectId: space.project_id,
    projectKey: groups.find((group) => group.project_id === space.project_id)?.project_key ?? null,
    spaceId: space.id,
    renderer: null,
  });

  const renderSpaceRow = (space: Space & TaggedRow, place: SidebarArrangedRowContext<Space & TaggedRow>): JSX.Element => {
    const active = selectedSpaceId === space.id;
    const title = space.title || 'Untitled space';
    return (
      <SidebarItemRow
        key={place.key}
        actions={place.actions([tagsCommand(`space:${space.id}`)])}
        reorder={place.reorder}
        drag={place.drag}
        className="spaces-tree__space"
        label={title}
        selectionLabel={`${title} (${spaceTypeLabel(space.default_renderer)})`}
        selected={active}
        ariaCurrent={active ? 'true' : undefined}
        leading={(
          <SpaceTypeIndicator
            renderer={space.default_renderer}
            className="spaces-tree__space-type"
            data-testid={`space-row-type-${space.id}`}
          />
        )}
        onSelect={() => selectSpace(space)}
      />
    );
  };

  const renderChooser = (): JSX.Element | null => {
    if (!popover || popover.mode !== 'create') return null;
    const target = popover.target;
    const isTopLevel = target.kind === 'top-level';
    const label = target.kind === 'top-level'
      ? 'New space'
      : `New space in ${target.projectName}`;
    const selectedTypeLabel = spaceTypeLabel(createRenderer);
    const seedCompatible = canSeedRenderer(createRenderer);
    const createWithSeed = seedCompatible && seedAfterCreate;
    return (
      <div className="spaces-tree__chooser" role="dialog" aria-label={label} data-testid="space-create-chooser">
        <div className="spaces-tree__chooser-title">{label}</div>
        {createError && <DetailPaneNotice severity="error" density="compact" testId="space-create-error">{createError}</DetailPaneNotice>}
        <label className="spaces-tree__chooser-field">
          <span>Title</span>
          <input
            type="text"
            value={blankTitle}
            autoFocus
            data-testid="space-create-title"
            placeholder="Space title"
            onChange={(event) => setBlankTitle((event.currentTarget as HTMLInputElement).value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && blankTitle.trim()) {
                void doCreate(popover.target, blankTitle, createRenderer, createWithSeed);
              }
            }}
          />
        </label>
        <div className="spaces-tree__chooser-field">
          <span>Type</span>
          <div className="spaces-tree__type-options" role="group" aria-label="Space type">
            {SPACE_TYPE_OPTIONS.map((value) => (
              <button
                key={value}
                type="button"
                className="spaces-tree__type-option"
                data-active={createRenderer === value}
                data-testid={`space-create-type-${value}`}
                aria-pressed={createRenderer === value}
                onClick={() => {
                  setCreateRenderer(value);
                  if (!canSeedRenderer(value)) {
                    setSeedAfterCreate(false);
                  }
                }}
              >
                <SpaceTypeIndicator renderer={value} showLabel className="spaces-tree__type-indicator" />
              </button>
            ))}
          </div>
        </div>
        <label className="spaces-tree__seed-option" data-disabled={seedCompatible ? 'false' : 'true'}>
          <input
            type="checkbox"
            checked={seedAfterCreate}
            disabled={!seedCompatible}
            data-testid="space-create-seed-toggle"
            onChange={(event) => setSeedAfterCreate((event.currentTarget as HTMLInputElement).checked)}
          />
          <span>Seed after creation</span>
        </label>
        {/* Project picker: only shown for the top-level create button (issue 6fdd924).
            Lets the user place the new space in any project from the registry, including
            projects that own zero existing spaces. Default (empty value) = top-level. */}
        {isTopLevel ? (
          <label className="spaces-tree__chooser-field">
            <span>Project</span>
            <NativeSelect
              className="spaces-tree__chooser-select"
              data-testid="space-create-project"
              value={chooserProjectId ?? ''}
              onChange={(event) => {
                const val = (event.currentTarget as HTMLSelectElement).value;
                setChooserProjectId(val || null);
                chooserProjectKeyRef.current =
                  chooserProjects.find((project) => project.id === val)?.project_key ?? null;
              }}
            >
              <option value="">Top level (no project)</option>
              {chooserProjects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.display_name || p.project_key || p.id}
                </option>
              ))}
            </NativeSelect>
          </label>
        ) : null}
        <div className="spaces-tree__chooser-actions">
          <button
            type="button"
            className="spaces-tree__chooser-action"
            disabled={!blankTitle.trim() || creating}
            data-testid="space-create-submit"
            onClick={() => void doCreate(popover.target, blankTitle, createRenderer, createWithSeed)}
          >
            {creating
              ? 'Creating...'
              : createWithSeed
                ? `Create and seed ${selectedTypeLabel}`
                : `Create ${selectedTypeLabel}`}
          </button>
        </div>
      </div>
    );
  };

  const renderSeedDialog = (): JSX.Element | null => {
    if (!popover || popover.mode !== 'seed' || !popover.seedSpaceId) return null;
    return (
      <div className="spaces-tree__seed-overlay" data-testid="space-create-seed-overlay">
        <SpaceSeedDialog
          spaceId={popover.seedSpaceId}
          projectId={popover.seedProjectId ?? ''}
          onSeeded={handleSeeded}
          onClose={handleSeedClose}
        />
      </div>
    );
  };

  // FIXED header row (the container renders it as `.view-sidebar__header`,
  // outside the single scroll owner `.view-sidebar__body`).
  const header = (
    <>
    <SidebarSearchFilterHeader
      value={filter}
      onValueChange={setFilter}
      placeholder="Filter spaces..."
      searchAriaLabel="Filter spaces"
      clearAriaLabel="Clear spaces filter"
      inputType="text"
      complete={spaceQuery.complete}
      filterTrigger={{
        ariaLabel: 'Space filter and sort options',
        title: 'Space filter and sort options',
        open: filterMenuOpen,
        count: entityFilterCount(spaceQuery, arrangement.sort),
        onToggle: () => setFilterMenuOpen((open) => !open),
      }}
      panel={filterMenuOpen ? {
        id: 'spaces-filter-sort-panel',
        ariaLabel: 'Space filter and sort options',
        onDismiss: () => setFilterMenuOpen(false),
        children: (
          <EntityFilterMenu
            state={spaceQuery}
            query={filter}
            onQueryChange={setFilter}
            groupBy={{ options: arrangement.groupByOptions, value: arrangement.groupBy, onChange: arrangement.setGroupBy }}
            sort={arrangement.sort}
          />
        ),
      } : undefined}
      testId="spaces-sidebar"
      inputTestId="spaces-filter-input"
    />
    {loadError && <DetailPaneNotice severity="error" density="compact" title="Spaces could not be loaded" testId="spaces-tree-error">{loadError}</DetailPaneNotice>}
    </>
  );

  return (
    <ViewSidebar
      hidden={hidden}
      {...VIEW_SIDEBAR_GEOMETRY.spaces}
      ariaLabel="Spaces"
      className="spaces-tree"
      as="div"
      containerRef={containerRef}
      header={header}
    >
      <SidebarArrangedList
        ariaLabel="Spaces"
        selectedId={selectedSpaceId}
        onSelect={selectSpace}
        testId="spaces-tree-scroll"
        settled={loaded && !loadError}
        arrangement={arrangement}
        fold={fold}
        leading={(
          <SidebarLeadingActionRow
            label="New space"
            icon={<Icon name="newChat" data-sidebar-action-icon="new-chat" size={16} />}
            testId="create-top-level"
            onPress={() => openChooser({ kind: 'top-level' })}
          />
        )}
        renderRow={renderSpaceRow}
        projectHeading={(projectId, projectName) => ({
          action: {
            label: `Create space in ${projectName}`,
            icon: <Icon name="addSpace" size={14} />,
            onPress: () => openChooser({
              kind: 'project',
              projectId,
              projectKey: groups.find((group) => group.project_id === projectId)?.project_key ?? null,
              projectName,
            }),
          },
        })}
      />

      {/* Popover/overlay stay INSIDE the frame so the containerRef-based
          outside-click handler treats clicks within them as "inside". */}
      {renderChooser()}
      {renderSeedDialog()}
    </ViewSidebar>
  );
}
