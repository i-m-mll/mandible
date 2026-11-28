import { useCallback, useMemo, useState, type ReactNode } from 'react';

import type { SidebarPinView } from '../../api';
import { useSidebarOrderPreference, type SidebarOrder } from '../../hooks/useSidebarOrderPreference';
import { useSidebarReorder } from '../../hooks/useSidebarReorder';
import {
  entitySortFor,
  entitySortKey as entitySortKeyOf,
  entitySortOptions,
  normalizeEntitySort,
  sortEntityRows,
  type EntitySort,
} from '../../query/entity-sort';
import type { EntityDeclaration } from '../../types/entity-metadata';
import { Icon } from '../icons/Icon';
import { appTip } from './AppHoverTips';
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

type ViewChoice = 'group-by' | 'sort';

const choiceStorageKey = (choice: ViewChoice, view: SidebarPinView) => `mandible.sidebar.${choice}:v1:${view}`;

function readChoice(choice: ViewChoice, view: SidebarPinView): unknown {
  try {
    return window.localStorage.getItem(choiceStorageKey(choice, view));
  } catch {
    return null;
  }
}

/** A choice a view keeps in the browser, read through `normalize` so a stale value reads as the default. */
function useStoredChoice<T extends string>(choice: ViewChoice, view: SidebarPinView, normalize: (value: unknown) => T) {
  const [stored, setStored] = useState(() => readChoice(choice, view));
  const value = normalize(stored);
  const setValue = useCallback((next: T) => {
    setStored(next);
    try {
      window.localStorage.setItem(choiceStorageKey(choice, view), next);
    } catch {
      // The in-memory choice stays usable when browser storage is unavailable.
    }
  }, [choice, view]);
  return [value, setValue] as const;
}

/** A view's stored Group-by choice, for reads outside a component, such as route warmup. */
export function storedSidebarGroupBy(view: SidebarPinView, options: readonly SidebarGroupByOption[]): SidebarGroupBy {
  return normalizeSidebarGroupBy(readChoice('group-by', view), options);
}

/** A view's Group-by choice, kept in the browser per view. */
export function useSidebarGroupBy(view: SidebarPinView, options: readonly SidebarGroupByOption[]) {
  return useStoredChoice('group-by', view, (value) => normalizeSidebarGroupBy(value, options));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any row type's declaration reads the same way here
type SortDeclaration = Pick<EntityDeclaration<any>, 'fields' | 'naturalOrder' | 'defaultSort'>;

/** A view's stored Sort choice, for reads outside a component, such as route warmup. */
export function storedSidebarSort(view: SidebarPinView, declaration: SortDeclaration): EntitySort {
  return normalizeEntitySort(declaration, readChoice('sort', view));
}

/** A view's Sort choice, kept in the browser per view, with the choices its declaration offers. */
export function useSidebarSort(view: SidebarPinView, declaration: SortDeclaration) {
  const [sort, setSort] = useStoredChoice('sort', view, (value) => normalizeEntitySort(declaration, value));
  const options = useMemo(() => entitySortOptions(declaration), [declaration]);
  return { value: sort, options, onChange: setSort, isDefault: sort === declaration.defaultSort, reset: () => setSort(declaration.defaultSort) };
}

export type SidebarSortState = ReturnType<typeof useSidebarSort>;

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
  declaration: Pick<EntityDeclaration<T>, 'fields' | 'projects' | 'naturalOrder' | 'defaultSort'>;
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
  const projects = options.projects ?? options.declaration.projects ?? NO_PROJECTS;
  const groupByOptions = useMemo(() => sidebarGroupByOptions(options.declaration), [options.declaration]);
  const [groupBy, setGroupBy] = useSidebarGroupBy(options.view, groupByOptions);
  const sort = useSidebarSort(options.view, options.declaration as SortDeclaration);
  const sortedRows = useMemo(
    () => sortEntityRows(options.declaration, sort.value, options.rows),
    [options.declaration, options.rows, sort.value],
  );
  const sections = useMemo(() => arrangeSidebarItems({
    rows: sortedRows,
    getId: options.getId,
    pinnedIds: pins.ids,
    groupBy,
    projects,
    fields: options.declaration.fields as never,
    projectOrder: order.value.projectOrder,
    projectLabel: options.projectLabel,
  }), [groupBy, options.declaration, options.getId, options.projectLabel, sortedRows, order.value.projectOrder, pins.ids, projects]);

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
    sort,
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

/** The Sort section of a view's filter menu: one choice per sortable field, and its direction. */
export function SidebarSortSection({ sort }: { sort: SidebarSortState }): JSX.Element | null {
  if (sort.options.length === 0) return null;
  const key = entitySortKeyOf(sort.value);
  const descending = sort.value.endsWith(':desc');
  return (
    <div className="sidebar-search-filter__section">
      <span className="sidebar-search-filter__label">Sort</span>
      <div className="sidebar-search-filter__sort">
        <div className="sidebar-search-filter__options sidebar-search-filter__options--segmented" role="group" aria-label="Sort">
          {sort.options.map((option) => (
            <button
              key={option.key}
              type="button"
              aria-pressed={key === option.key}
              className={`sidebar-search-filter__option${key === option.key ? ' sidebar-search-filter__option--active' : ''}`}
              onClick={() => sort.onChange(entitySortFor(option, sort.value))}
            >
              {option.label}
            </button>
          ))}
        </div>
        {key === 'natural' ? null : (
          <button
            type="button"
            className="sidebar-search-filter__direction"
            aria-label={descending ? 'Descending' : 'Ascending'}
            {...appTip(descending ? 'Descending' : 'Ascending')}
            onClick={() => sort.onChange(`${key}:${descending ? 'asc' : 'desc'}`)}
          >
            <Icon name={descending ? 'sortDescending' : 'sortAscending'} />
          </button>
        )}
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
