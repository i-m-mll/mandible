import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { listCanonicalProjects, type CanonicalProject, type SidebarPinView } from '../../api';
import { useSidebarOrderPreference, type SidebarOrder } from '../../hooks/useSidebarOrderPreference';
import { useSidebarReorder } from '../../hooks/useSidebarReorder';
import type { EntityDeclaration } from '../../types/entity-metadata';
import { Icon } from '../icons/Icon';
import {
  arrangeSidebarItems,
  normalizeSidebarGroupBy,
  sidebarGroupByOptions,
  sidebarSectionRows,
  togglePinnedId,
  type SidebarGroupBy,
  type SidebarGroupByOption,
  type SidebarItemSection,
} from './sidebar-arrangement';
import type { SidebarFold } from './sidebar-fold';
import { mergeSidebarSubsetOrder, type SidebarReorderBinding } from './sidebar-order';
import { SidebarGroupNode } from './SidebarGroupNode';
import { SidebarItemPinAction } from './SidebarItemRow';

const NO_PROJECTS = (): readonly string[] => [];

const groupByStorageKey = (view: SidebarPinView) => `mandible.sidebar.group-by:v1:${view}`;

function readGroupBy(view: SidebarPinView): unknown {
  try {
    return window.localStorage.getItem(groupByStorageKey(view));
  } catch {
    return null;
  }
}

/** A view's stored Group-by choice, for reads outside a component, such as route warmup. */
export function storedSidebarGroupBy(view: SidebarPinView, options: readonly SidebarGroupByOption[]): SidebarGroupBy {
  return normalizeSidebarGroupBy(readGroupBy(view), options);
}

/** A view's Group-by choice, kept in the browser per view. */
export function useSidebarGroupBy(view: SidebarPinView, options: readonly SidebarGroupByOption[]) {
  const [stored, setStored] = useState(() => readGroupBy(view));
  const groupBy = normalizeSidebarGroupBy(stored, options);
  const setGroupBy = useCallback((next: SidebarGroupBy) => {
    setStored(next);
    try {
      window.localStorage.setItem(groupByStorageKey(view), next);
    } catch {
      // The in-memory choice stays usable when browser storage is unavailable.
    }
  }, [view]);
  return [groupBy, setGroupBy] as const;
}

let projectLabelCache: ReadonlyMap<string, string> = new Map();

function projectLabels(projects: readonly CanonicalProject[]): ReadonlyMap<string, string> {
  return new Map(projects.map((project) => [project.id, project.display_name || project.project_key || project.id]));
}

/** The display name of each registered project, by id. */
export function useProjectLabels(): (projectId: string) => string {
  const [labels, setLabels] = useState(projectLabelCache);
  useEffect(() => {
    let active = true;
    const show = (projects: CanonicalProject[]) => {
      projectLabelCache = projectLabels(projects);
      if (active) setLabels(projectLabelCache);
    };
    listCanonicalProjects({ warm: true, onCached: show }).then(show).catch(() => undefined);
    return () => { active = false; };
  }, []);
  return useCallback((projectId: string) => labels.get(projectId) ?? projectId, [labels]);
}

/** Pin and unpin in one view, and reorder its pins. */
export function pinsOf(order: SidebarOrder, view: SidebarPinView) {
  const ids = order.value.pins[view] ?? [];
  return {
    ids,
    ready: order.ready,
    isPinned: (id: string) => ids.includes(id),
    toggle: (id: string) => order.patch((current) => ({
      ...current,
      pins: { ...current.pins, [view]: togglePinnedId(current.pins[view] ?? [], id) },
    })),
    reorder: (visibleIds: readonly string[], reorderedIds: readonly string[]) => order.patch((current) => ({
      ...current,
      pins: { ...current.pins, [view]: mergeSidebarSubsetOrder(current.pins[view] ?? [], visibleIds, reorderedIds) },
    })),
  };
}

/** Reorder the visible subset of the shared project order. */
export function reorderProjects(order: SidebarOrder, visibleIds: readonly string[], reorderedIds: readonly string[]): void {
  order.patch((current) => ({
    ...current,
    projectOrder: mergeSidebarSubsetOrder(current.projectOrder, visibleIds, reorderedIds),
  }));
}

type ArrangementOptions<T> = {
  view: SidebarPinView;
  /** The entity's declaration, whose grouping fields become Group-by choices. */
  declaration: Pick<EntityDeclaration<T>, 'fields' | 'projects'> | null;
  rows: readonly T[];
  getId(row: T): string;
  /** The projects of a row; defaults to the declaration's resolver. */
  projects?: (row: T) => readonly string[];
  projectLabel(projectId: string): string;
  rowLabel(row: T): string;
  /** While searching, nodes cannot be reordered. */
  searching: boolean;
};

export type SidebarArrangementState<T> = ReturnType<typeof useSidebarArrangement<T>>;

/**
 * A view's sidebar arrangement: Pinned at the top, then its Group-by nodes, then the items with no group. Projects
 * follow the one per-user project order.
 */
export function useSidebarArrangement<T>(options: ArrangementOptions<T>) {
  const order = useSidebarOrderPreference();
  const pins = pinsOf(order, options.view);
  const projects = options.projects ?? options.declaration?.projects ?? NO_PROJECTS;
  const groupByOptions = useMemo(
    () => sidebarGroupByOptions(options.declaration, Boolean(options.projects ?? options.declaration?.projects)),
    [options.declaration, options.projects],
  );
  const [groupBy, setGroupBy] = useSidebarGroupBy(options.view, groupByOptions);
  const sections = useMemo(() => arrangeSidebarItems({
    rows: options.rows,
    getId: options.getId,
    pinnedIds: pins.ids,
    groupBy,
    projects,
    fields: options.declaration?.fields as never,
    projectOrder: order.value.projectOrder,
    projectLabel: options.projectLabel,
  }), [groupBy, options.declaration, options.getId, options.projectLabel, options.rows, order.value.projectOrder, pins.ids, projects]);

  const pinnedRows = sections.find((section) => section.kind === 'pinned')?.rows ?? [];
  const pinnedIds = pinnedRows.map(options.getId);
  const pinReorder = useSidebarReorder({
    ids: pinnedIds,
    disabled: !order.ready || options.searching,
    label: (id) => {
      const row = pinnedRows.find((candidate) => options.getId(candidate) === id);
      return row ? options.rowLabel(row) : id;
    },
    onCommit: (ids) => pins.reorder(pinnedIds, ids),
  });
  const projectSections = sections.filter((section) => section.kind === 'group' && section.projectId !== null);
  const projectIds = projectSections.map((section) => (section as { projectId: string }).projectId);
  const projectReorder = useSidebarReorder({
    ids: projectIds,
    disabled: !order.ready || options.searching,
    label: options.projectLabel,
    onCommit: (ids) => reorderProjects(order, projectIds, ids),
  });

  return {
    order,
    sections,
    groupBy,
    setGroupBy,
    groupByOptions,
    pins,
    pinReorder,
    projectReorder,
    getId: options.getId,
    rowLabel: options.rowLabel,
  };
}

/** The Group-by section of a view's filter menu. */
export function SidebarGroupBySection({
  options,
  value,
  onChange,
}: {
  options: readonly SidebarGroupByOption[];
  value: SidebarGroupBy;
  onChange(value: SidebarGroupBy): void;
}): JSX.Element {
  return (
    <div className="sidebar-search-filter__section">
      <span className="sidebar-search-filter__label">Group by</span>
      <div className="sidebar-search-filter__options sidebar-search-filter__options--segmented" role="group" aria-label="Group by">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={value === option.value}
            className={`sidebar-search-filter__option${value === option.value ? ' sidebar-search-filter__option--active' : ''}`}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export type SidebarArrangedRowContext<T> = {
  /** Unique to the row's place: a row under several projects has one key per project. */
  key: string;
  section: SidebarItemSection<T>;
  pinned: boolean;
  /** The row's Pin action. */
  pinAction: ReactNode;
  reorder?: SidebarReorderBinding;
};

/** The arranged sidebar body: Pinned, then the Group-by nodes, then the ungrouped items. */
export function SidebarArrangedList<T>({
  arrangement,
  fold,
  renderRow,
  projectAction,
  bodyAs = 'div',
  className,
  leading,
  restAttributes,
  testId,
}: {
  arrangement: SidebarArrangementState<T>;
  fold: SidebarFold;
  renderRow(row: T, context: SidebarArrangedRowContext<T>): ReactNode;
  projectAction?(projectId: string, label: string): { label: string; icon: ReactNode; onPress(): void };
  bodyAs?: 'div' | 'ul';
  className?: string;
  /** Content above Pinned, such as a leading action row. */
  leading?: ReactNode;
  /** Attributes of the ungrouped items' container, such as a reorder list. */
  restAttributes?: { 'data-sidebar-reorder-list': string };
  testId?: string;
}): JSX.Element {
  const { getId, rowLabel, pins, pinReorder, projectReorder } = arrangement;
  const row = (section: SidebarItemSection<T>, item: T) => {
    const id = getId(item);
    const pinned = section.kind === 'pinned';
    return renderRow(item, {
      key: `${section.key}/${id}`,
      section,
      pinned,
      pinAction: (
        <SidebarItemPinAction
          label={rowLabel(item)}
          pressed={pinned}
          disabled={!pins.ready}
          onPress={() => pins.toggle(id)}
        />
      ),
      reorder: pinned ? pinReorder.binding(id) : undefined,
    });
  };
  const Rows = bodyAs;
  return (
    <div className={className} data-testid={testId} {...projectReorder.list}>
      {leading}
      {arrangement.sections.some((section) => section.kind === 'group' && section.projectId !== null) ? projectReorder.assistive : null}
      {arrangement.sections.some((section) => section.kind === 'pinned') ? pinReorder.assistive : null}
      {arrangement.sections.map((section) => {
        if (section.kind === 'rest') {
          return <Rows key={section.key} className="sidebar-arranged-list__rest" {...restAttributes}>{section.rows.map((item) => row(section, item))}</Rows>;
        }
        const expanded = fold.expanded(section.key);
        const projectId = section.kind === 'group' ? section.projectId : null;
        const common = {
          id: `sidebar-${section.key.replace(/[^A-Za-z0-9_-]/g, '-')}`,
          derived: true,
          label: section.kind === 'pinned' ? 'Pinned' : section.label,
          bodyAs,
          expanded,
          onToggle: () => fold.toggle(section.key),
          children: section.rows.map((item) => row(section, item)),
        };
        if (projectId === null) {
          return (
            <SidebarGroupNode
              key={section.key}
              {...common}
              presentation="category"
              bodyAttributes={section.kind === 'pinned' ? pinReorder.list : undefined}
            />
          );
        }
        return (
          <SidebarGroupNode
            key={section.key}
            {...common}
            presentation="folder"
            leadingIcon={<Icon name="projects" size={13} />}
            reorder={projectReorder.binding(projectId)}
            action={projectAction?.(projectId, common.label)}
          />
        );
      })}
    </div>
  );
}

/** The rows of an arrangement in display order, for keyboard navigation. */
export function arrangedNavigationRows<T>(arrangement: SidebarArrangementState<T>, fold: SidebarFold) {
  return sidebarSectionRows(arrangement.sections, arrangement.getId, (section) => (
    section.kind === 'rest' || fold.expanded(section.key)
  ));
}
