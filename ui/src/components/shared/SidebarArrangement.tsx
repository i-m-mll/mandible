import {
  useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode,
} from 'react';

import type { SidebarCategory, SidebarPinView, SidebarSectionSort } from '../../api';
import { command, unless, useRegisterCommands, type CommandMenuEntry, type MandibleCommand, type SubmenuCommand } from '../../commands';
import { useSidebarOrderPreference, type SidebarOrder } from '../../hooks/useSidebarOrderPreference';
import { useSidebarReorder } from '../../hooks/useSidebarReorder';
import {
  entitySortDirection,
  entitySortFor,
  entitySortKey as entitySortKeyOf,
  entitySortOptions,
  normalizeEntitySort,
  offeredEntitySort,
  type EntitySort,
} from '../../query/entity-sort';
import { ENTITY_PLURALS, TAG_FIELD_KEY, type EntityDeclaration } from '../../types/entity-metadata';
import { Icon } from '../icons/Icon';
import { appTip } from './AppHoverTips';
import { tagGroupCommands } from './EntityTagsEditor';
import {
  arrangeSidebarItems,
  normalizeSidebarGroupBy,
  mapSidebarSectionRows,
  orderSidebarSections,
  placeInSidebarCategory,
  readSidebarViewOrder,
  resolveSidebarSectionOrder,
  SIDEBAR_VIEW_SORT_KEY,
  sidebarGroupKey,
  sidebarGroupOrderKey,
  withSidebarOrderChoice,
  sidebarCategoryOf,
  sidebarGroupByOptions,
  sidebarRowSections,
  sidebarSectionLabel,
  togglePinnedId,
  type SidebarGroupBy,
  type SidebarGroupByOption,
  type SidebarItemSection,
} from './sidebar-arrangement';
import { useSidebarDisclosure, type SidebarDisclosure } from './sidebar-disclosure';
import type { SidebarFold } from './sidebar-fold';
import { useSidebarGroupLimit } from './sidebar-group-settings';
import {
  mergeSidebarSubsetOrder,
  type SidebarDragSource,
  type SidebarDropTarget,
  type SidebarReorderBinding,
} from './sidebar-order';
import { SidebarGroupNode, SidebarGroupNodeHeader, sidebarGroupNodeClassName, type SidebarGroupNodeHeaderProps } from './SidebarGroupNode';
import { SidebarItemOverflowMenu, SidebarItemPinAction } from './SidebarItemRow';
import { SIDEBAR_TREE_PRIMARY, SidebarTree, useSidebarRowPx, useSidebarTreeRow } from './SidebarTree';
import { copyText } from './DetailHeaderIdentity';
import {
  NO_SIDEBAR_SELECTION,
  SidebarRowSelectionContext,
  selectSidebarRow,
  selectedSidebarIds,
  type SidebarSelection,
  type SidebarSelectionGesture,
} from './sidebar-selection';
import {
  flattenSidebarTree,
  sidebarTreePath,
  type SidebarHeaderSection,
  type SidebarSectionPaging,
  type SidebarTreeNesting,
  type SidebarTreeRow,
} from './sidebar-tree';

const NO_PROJECTS = (): readonly string[] => [];

type ViewChoice = 'group-by' | 'sort';

const TAG_GROUP_BY = `field:${TAG_FIELD_KEY}` as const;

const choiceStorageKey = (choice: ViewChoice, view: SidebarPinView) => `mandible.sidebar.${choice}:v1:${view}`;

function readChoice(choice: ViewChoice, view: SidebarPinView): unknown {
  try {
    return window.localStorage.getItem(choiceStorageKey(choice, view));
  } catch {
    return null;
  }
}

/** Choices browser storage could not keep, held for the running app; and who reads each choice. */
const unstoredChoices = new Map<string, string>();
const choiceListeners = new Map<string, Set<() => void>>();

function subscribeChoice(key: string, listener: () => void): () => void {
  const listeners = choiceListeners.get(key) ?? new Set();
  choiceListeners.set(key, listeners);
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * A choice a view keeps in the browser, read through `normalize` so a stale value reads as the default. Every reader
 * of one view's choice sees the same value.
 */
function useStoredChoice<T extends string>(choice: ViewChoice, view: SidebarPinView, normalize: (value: unknown) => T) {
  const key = choiceStorageKey(choice, view);
  const stored = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeChoice(key, listener), [key]),
    () => unstoredChoices.get(key) ?? readChoice(choice, view),
  );
  const value = normalize(stored);
  const setValue = useCallback((next: T) => {
    try {
      window.localStorage.setItem(key, next);
      unstoredChoices.delete(key);
    } catch {
      unstoredChoices.set(key, next);
    }
    choiceListeners.get(key)?.forEach((listener) => listener());
  }, [key]);
  return [value, setValue] as const;
}

/** A view's stored Group-by choice, for reads outside a component, such as route warmup. */
export function storedSidebarGroupBy(
  view: SidebarPinView,
  options: readonly SidebarGroupByOption[],
  initial?: SidebarGroupBy,
): SidebarGroupBy {
  return normalizeSidebarGroupBy(readChoice('group-by', view) ?? initial, options);
}

/** A view's Group-by choice, kept in the browser per view; `initial` until the user makes one. */
export function useSidebarGroupBy(view: SidebarPinView, options: readonly SidebarGroupByOption[], initial?: SidebarGroupBy) {
  return useStoredChoice('group-by', view, (value) => normalizeSidebarGroupBy(value ?? initial, options));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any row type's declaration reads the same way here
type SortDeclaration = Pick<EntityDeclaration<any>, 'fields' | 'naturalOrder' | 'defaultSort'>;

function forgetBrowserSort(view: SidebarPinView): void {
  try {
    window.localStorage.removeItem(choiceStorageKey('sort', view));
  } catch {
    // Browser storage that cannot be written holds no Sort to forget.
  }
}

/**
 * A view's Sort: the root of its order choices in the per-user sidebar order. Until a view has one there, the Sort
 * this browser kept before the choice moved there stands in, and is carried over once the order loads.
 */
export function storedSidebarSort(
  view: SidebarPinView,
  declaration: SortDeclaration,
  order: SidebarOrder['value'] | null | undefined,
): EntitySort {
  return offeredEntitySort(declaration, order?.sorts[view]?.[SIDEBAR_VIEW_SORT_KEY])
    ?? normalizeEntitySort(declaration, readChoice('sort', view));
}

/** A view's Sort, kept in the per-user sidebar order, with the choices its declaration offers. */
export function useSidebarSort(view: SidebarPinView, declaration: SortDeclaration) {
  const order = useSidebarOrderPreference();
  const sort = storedSidebarSort(view, declaration, order.value);
  const options = useMemo(() => entitySortOptions(declaration), [declaration]);
  const browserSort = readChoice('sort', view);
  useEffect(() => {
    if (!order.ready || browserSort === null) return;
    // The carried-over Sort stood over the section choices already, so it removes none of them.
    order.patch((current) => (current.sorts[view]?.[SIDEBAR_VIEW_SORT_KEY] !== undefined ? current : {
      ...current,
      sorts: { ...current.sorts, [view]: { ...current.sorts[view], [SIDEBAR_VIEW_SORT_KEY]: normalizeEntitySort(declaration, browserSort) } },
    }));
    forgetBrowserSort(view);
  }, [browserSort, declaration, order.patch, order.ready, view]);
  const setSort = useCallback(
    (next: EntitySort) => order.patch((current) => withOrderChoice(current, view, SIDEBAR_VIEW_SORT_KEY, next)),
    [order.patch, view],
  );
  return { value: sort, options, onChange: setSort, isDefault: sort === declaration.defaultSort, reset: () => setSort(declaration.defaultSort) };
}

export type SidebarSortState = ReturnType<typeof useSidebarSort>;

/** `current` with `view`'s order choice at `key` set, or cleared for `null`, removing the choices beneath it. */
function withOrderChoice(
  current: SidebarOrder['value'],
  view: SidebarPinView,
  key: string,
  choice: SidebarSectionSort | null,
): SidebarOrder['value'] {
  return { ...current, sorts: { ...current.sorts, [view]: withSidebarOrderChoice(current.sorts[view] ?? {}, key, choice) } };
}

/** Pin and unpin in one view, and reorder its pins; reordering makes Pinned's order manual. */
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
    reorder: (visibleIds: readonly string[], reorderedIds: readonly string[]) => order.patch((current) => withOrderChoice({
      ...current,
      pins: { ...current.pins, [view]: mergeSidebarSubsetOrder(current.pins[view] ?? [], visibleIds, reorderedIds) },
    }, view, 'pinned', null)),
  };
}

const SIDEBAR_ITEM_DRAG_TYPE = 'application/x-mandible-sidebar-item';

function newCategoryId(): string {
  return crypto.randomUUID();
}

function askCategoryLabel(title: string, current = ''): string | null {
  const label = window.prompt(title, current)?.trim();
  return label ? label : null;
}

/**
 * A view's categories: making, renaming, deleting and reordering them, placing items in them by menu or by dragging a
 * row onto one, and the palette's New category. Placing a pinned item unpins it, so it shows where it was placed.
 */
export function useSidebarCategories({ view, order, searching, rowLabel }: {
  view: SidebarPinView;
  order: SidebarOrder;
  searching: boolean;
  rowLabel(id: string): string;
}) {
  const list = order.value.categories[view] ?? [];
  const categoryOf = useMemo(() => sidebarCategoryOf(list), [list]);
  const update = useCallback((change: (categories: SidebarCategory[], pins: string[]) => {
    categories: SidebarCategory[]; pins?: string[];
  }) => order.patch((current) => {
    const next = change(current.categories[view] ?? [], current.pins[view] ?? []);
    return {
      ...current,
      categories: { ...current.categories, [view]: next.categories },
      ...next.pins && { pins: { ...current.pins, [view]: next.pins } },
    };
  }), [order.patch, view]);

  const place = useCallback((itemId: string, categoryId: string | null) => update((categories, pins) => ({
    categories: placeInSidebarCategory(categories, itemId, categoryId),
    ...categoryId !== null && pins.includes(itemId) && { pins: pins.filter((id) => id !== itemId) },
  })), [update]);
  const create = useCallback((itemId?: string) => {
    const label = askCategoryLabel('New category');
    if (label === null) return;
    const id = newCategoryId();
    update((categories, pins) => ({
      categories: [
        ...itemId === undefined ? categories : placeInSidebarCategory(categories, itemId, null),
        { id, label, itemIds: itemId === undefined ? [] : [itemId] },
      ],
      ...itemId !== undefined && pins.includes(itemId) && { pins: pins.filter((pinned) => pinned !== itemId) },
    }));
  }, [update]);
  const rename = (category: SidebarCategory) => {
    const label = askCategoryLabel('Rename category', category.label);
    if (label === null) return;
    update((categories) => ({
      categories: categories.map((candidate) => (candidate.id === category.id ? { ...candidate, label } : candidate)),
    }));
  };
  const remove = (category: SidebarCategory) => order.patch((current) => withOrderChoice({
    ...current,
    categories: { ...current.categories, [view]: (current.categories[view] ?? []).filter((candidate) => candidate.id !== category.id) },
  }, view, `category:${category.id}`, null));

  const ids = list.map((category) => category.id);
  const reorder = useSidebarReorder({
    ids,
    disabled: !order.ready || searching,
    label: (id) => list.find((category) => category.id === id)?.label ?? id,
    onCommit: (reordered) => update((categories) => {
      const position = new Map(mergeSidebarSubsetOrder(categories.map((category) => category.id), ids, reordered)
        .map((id, index) => [id, index]));
      return { categories: [...categories].sort((left, right) => position.get(left.id)! - position.get(right.id)!) };
    }),
  });

  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const dragSource = (itemId: string): SidebarDragSource | undefined => (order.ready ? {
    draggable: true,
    onDragStart: (event) => {
      event.dataTransfer.setData(SIDEBAR_ITEM_DRAG_TYPE, itemId);
      event.dataTransfer.effectAllowed = 'move';
      setDragged(itemId);
    },
    onDragEnd: () => { setDragged(null); setOver(null); },
  } : undefined);
  /** Where a dragged row lands: in a category, or, for `null`, out of its category. */
  const dropTarget = (categoryId: string | null): SidebarDropTarget => {
    const key = categoryId ?? '';
    const accepts = (event: ReactDragEvent<HTMLElement>) => dragged !== null
      && event.dataTransfer.types.includes(SIDEBAR_ITEM_DRAG_TYPE)
      && (categoryId !== null || categoryOf.has(dragged));
    return {
      active: dragged !== null && over === key && categoryId !== null,
      handlers: {
        onDragOver: (event) => {
          if (!accepts(event)) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = 'move';
          if (over !== key) setOver(key);
        },
        onDragLeave: (event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null) && over === key) setOver(null);
        },
        onDrop: (event) => {
          if (!accepts(event)) return;
          event.preventDefault();
          event.stopPropagation();
          place(dragged!, categoryId);
          setDragged(null);
          setOver(null);
        },
      },
    };
  };

  /** The category commands of an item's menu. */
  const itemCommands = (itemId: string): CommandMenuEntry[] => {
    if (!order.ready) return [];
    const current = categoryOf.get(itemId) ?? null;
    const label = rowLabel(itemId);
    return [
      ...list.filter((category) => category.id !== current).map((category) => ({
        id: `sidebar.category.place:${category.id}`,
        title: `Move to ${category.label}`,
        label: `Move ${label} to ${category.label}`,
        enabled: true as const,
        run: () => place(itemId, category.id),
      })),
      { id: 'sidebar.category.create', title: 'Move to new category…', enabled: true as const, run: () => create(itemId) },
      ...current === null ? [] : [{
        id: 'sidebar.category.remove',
        title: `Remove from ${list.find((category) => category.id === current)!.label}`,
        enabled: true as const,
        run: () => place(itemId, null),
      }],
    ];
  };
  const nodeCommands = (category: SidebarCategory): CommandMenuEntry[] => [
    { id: 'sidebar.category.rename', title: 'Rename', label: `Rename ${category.label}`, enabled: true, run: () => rename(category) },
    { id: 'sidebar.category.delete', title: 'Delete', label: `Delete ${category.label}`, enabled: true, run: () => remove(category) },
  ];

  const ready = order.ready;
  const paletteCommands = useMemo(() => [command('sidebar.newCategory', {
    ...unless(!ready && 'Sidebar order is unavailable'),
    run: () => create(),
  })], [create, ready]);
  useRegisterCommands(paletteCommands);

  return { list, categoryOf, place, create, reorder, dragSource, dropTarget, itemCommands, nodeCommands, dragging: dragged !== null };
}

export type SidebarCategoriesState = ReturnType<typeof useSidebarCategories>;

/** A category's node: always shown, even empty, so it can take a dropped row. */
export function SidebarCategoryNode({ categories, category, fold, children }: {
  categories: SidebarCategoriesState;
  category: SidebarCategory;
  fold: SidebarFold;
  children: ReactNode;
}): JSX.Element {
  const key = `category:${category.id}`;
  return (
    <SidebarGroupNode
      id={`sidebar-${key.replace(/[^A-Za-z0-9_-]/g, '-')}`}
      presentation="category"
      label={category.label}
      expanded={fold.expanded(key)}
      onToggle={() => fold.toggle(key)}
      reorder={categories.reorder.binding(category.id)}
      drop={categories.dropTarget(category.id)}
      overflow={{ label: `Category actions for ${category.label}`, commands: categories.nodeCommands(category) }}
    >
      {children}
    </SidebarGroupNode>
  );
}

/**
 * A view's per-section order: each section's own choice, kept in the per-user sidebar order, resolved through its
 * header to the view's Sort; the order of the grouping's nodes; and the submenus that set them.
 */
export function useSidebarSectionSorts({ view, order, declaration, viewSort, groupBy }: {
  view: SidebarPinView;
  order: SidebarOrder;
  declaration: SortDeclaration;
  viewSort: EntitySort;
  groupBy: SidebarGroupBy;
}) {
  const stored = order.value.sorts[view];
  const viewOrder = useMemo(() => readSidebarViewOrder(declaration, stored), [declaration, stored]);
  const choices = viewOrder.sections;
  const groupOrder = groupBy === 'none' ? null : viewOrder.groups[groupBy] ?? null;
  const sortOptions = useMemo(() => entitySortOptions(declaration), [declaration]);
  const resolve = useCallback(
    (key: string) => resolveSidebarSectionOrder(choices, viewSort, groupBy, key),
    [choices, groupBy, viewSort],
  );
  const set = useCallback(
    (key: string, choice: SidebarSectionSort | null) => order.patch((current) => withOrderChoice(current, view, key, choice)),
    [order.patch, view],
  );
  const choice = (id: string, title: string, checked: boolean, run: () => void): MandibleCommand => ({
    id: `sidebar.section.sort.${id}`, title, enabled: true, checked, run,
  });
  /**
   * The submenu, titled `title`, that sets the order of section `key`'s rows and of every section beneath it. It
   * checks the order the section has now, its own or inherited. Absent while the order cannot be saved or nothing sorts.
   */
  const menu = (key: string, title: string): SubmenuCommand[] => {
    if (!order.ready || sortOptions.length === 0) return [];
    const resolved = resolve(key);
    const current = resolved === 'manual' ? 'natural' : resolved;
    return [{
      id: 'sidebar.section.sort',
      title,
      submenu: [
        {
          choices: true,
          commands: [
            ...key === 'pinned' ? [choice('manual', 'Manual', resolved === 'manual', () => set(key, null))] : [],
            ...sortOptions.map((option) => choice(
              option.key,
              option.label,
              resolved !== 'manual' && entitySortKeyOf(resolved) === option.key,
              () => set(key, entitySortFor(option, current)),
            )),
          ],
        },
        ...resolved === 'manual' || resolved === 'natural' ? [] : [{
          commands: [choice(
            'descending',
            'Descending',
            entitySortDirection(resolved) === 'desc',
            () => set(key, `${entitySortKeyOf(resolved)}:${entitySortDirection(resolved) === 'desc' ? 'asc' : 'desc'}`),
          )],
        }],
      ],
    }];
  };
  /** The grouping header's submenu that orders its nodes: their project or declared order, or by name. */
  const groupMenu = (grouping: Exclude<SidebarGroupBy, 'none'>): SubmenuCommand[] => {
    if (!order.ready) return [];
    const key = sidebarGroupOrderKey(grouping);
    const project = grouping === 'project';
    const name = grouping === groupBy ? groupOrder : null;
    return [{
      id: 'sidebar.groups.sort',
      title: project ? 'Sort projects by' : 'Sort groups by',
      submenu: [
        {
          choices: true,
          commands: [
            choice('groups.manual', project ? 'Manual' : 'Default', name === null, () => set(key, null)),
            choice('groups.name', 'Name', name !== null, () => set(key, name ?? 'name:asc')),
          ],
        },
        ...name === null ? [] : [{
          commands: [choice('groups.descending', 'Descending', name === 'name:desc', () => set(key, name === 'name:desc' ? 'name:asc' : 'name:desc'))],
        }],
      ],
    }];
  };
  return { viewSort, choices, groupOrder, resolve, set, menu, groupMenu };
}

export type SidebarSectionSortsState = ReturnType<typeof useSidebarSectionSorts>;

/**
 * Reorder the visible subset of the shared project order. The projects were shown in that order, or by name in `view`;
 * a move then writes the order shown, with the move applied, and returns the projects to Manual.
 */
export function reorderProjects(order: SidebarOrder, view: SidebarPinView, visibleIds: readonly string[], reorderedIds: readonly string[]): void {
  order.patch((current) => withOrderChoice({
    ...current,
    projectOrder: mergeSidebarSubsetOrder(current.projectOrder, visibleIds, reorderedIds),
  }, view, sidebarGroupOrderKey('project'), null));
}

const NO_PINS: readonly string[] = [];

type ArrangementOptions<T> = {
  view: SidebarPinView;
  /** The entity's declaration, whose grouping fields become Group-by choices. */
  declaration: Pick<EntityDeclaration<T>, 'entity' | 'fields' | 'projects' | 'reference' | 'naturalOrder' | 'defaultSort' | 'defaultGroupBy'>;
  rows: readonly T[];
  getId(row: T): string;
  /** The projects of a row; defaults to the declaration's resolver. */
  projects?: (row: T) => readonly string[];
  projectLabel(projectId: string): string;
  /** Groups of the current Group-by, project ids or field values, whose node shows even while no row is in them. */
  emptyGroups?: readonly string[];
  /** Groups of the current Group-by whose rows are not loaded, with how many they hold; see `arrangeSidebarItems`. */
  unloadedGroups?: Readonly<Record<string, number>>;
  /** Rows that come first in their section whatever the sort, such as a draft. */
  first?(row: T): boolean;
  /**
   * Pins the entity holds itself rather than the per-user sidebar order: pinned rows come first within their section,
   * after `first` rows, with no Pinned section, and a row's Pin action toggles the entity's pin.
   */
  pin?: { pinned(row: T): boolean; toggle(row: T): void };
  rowLabel(row: T): string;
  /** While searching, nodes cannot be reordered and every row of a capped section shows. */
  searching: boolean;
  /** Whether a search or filter narrows the rows, so that an empty category hides. */
  filtered: boolean;
};

export type SidebarArrangementState<T> = ReturnType<typeof useSidebarArrangement<T>>;

/**
 * A view's sidebar arrangement: Pinned at the top, then the categories, then its Group-by header over its nodes, then
 * the items with no group. Projects
 * follow the one per-user project order. Each Group-by node shows the app's group limit of rows until Show more.
 */
export function useSidebarArrangement<T>(options: ArrangementOptions<T>) {
  const order = useSidebarOrderPreference();
  const groupLimit = useSidebarGroupLimit();
  const disclosure = useSidebarDisclosure(options.view, options.searching);
  const pins = pinsOf(order, options.view);
  const projects = options.projects ?? options.declaration.projects ?? NO_PROJECTS;
  const groupByOptions = useMemo(() => sidebarGroupByOptions(options.declaration), [options.declaration]);
  const [groupBy, setGroupBy] = useSidebarGroupBy(options.view, groupByOptions, options.declaration.defaultGroupBy);
  const sort = useSidebarSort(options.view, options.declaration as SortDeclaration);
  const sectionSorts = useSidebarSectionSorts({
    view: options.view, order, declaration: options.declaration as SortDeclaration, viewSort: sort.value, groupBy,
  });
  const { pin } = options;
  const first = useMemo(() => {
    const { first: lead } = options;
    if (!pin) return lead;
    if (!lead) return pin.pinned;
    return (row: T) => lead(row) || pin.pinned(row);
  }, [options.first, pin]);
  const rowById = useMemo(() => new Map(options.rows.map((row) => [options.getId(row), row])), [options.getId, options.rows]);
  const categories = useSidebarCategories({
    view: options.view,
    order,
    searching: options.searching,
    rowLabel: (id) => {
      const row = rowById.get(id);
      return row ? options.rowLabel(row) : id;
    },
  });
  const sections = useMemo(() => {
    const ordered = orderSidebarSections(arrangeSidebarItems({
      rows: options.rows,
      getId: options.getId,
      pinnedIds: pin ? NO_PINS : pins.ids,
      categories: categories.list,
      filtered: options.filtered,
      groupBy,
      projects,
      fields: options.declaration.fields as never,
      projectOrder: order.value.projectOrder,
      projectLabel: options.projectLabel,
      emptyGroups: options.emptyGroups,
      unloadedGroups: options.unloadedGroups,
      groupOrder: sectionSorts.groupOrder,
    }), options.declaration, sectionSorts.resolve);
    if (!first) return ordered;
    const lead = options.first;
    const rank = (row: T) => (lead?.(row) ? 0 : pin?.pinned(row) ? 1 : 2);
    return mapSidebarSectionRows(ordered, (section) => [0, 1, 2].flatMap((place) => section.rows.filter((row) => rank(row) === place)));
  }, [first, pin, options.first, groupBy, options.declaration, options.getId, options.projectLabel, options.emptyGroups, options.unloadedGroups, options.filtered, options.rows, order.value.projectOrder, pins.ids, categories.list, projects, sectionSorts.resolve, sectionSorts.groupOrder]);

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
  const projectIds = sidebarRowSections(sections)
    .flatMap((section) => (section.kind === 'group' && section.groupBy === 'project' ? [section.value] : []));
  const projectReorder = useSidebarReorder({
    ids: projectIds,
    disabled: !order.ready || options.searching,
    label: options.projectLabel,
    onCommit: (ids) => reorderProjects(order, options.view, projectIds, ids),
  });

  return {
    order,
    sections,
    groupBy,
    setGroupBy,
    groupByOptions,
    sort,
    sectionSorts,
    pins,
    pinReorder,
    projectReorder,
    projectIds,
    categories,
    groupLimit,
    disclosure,
    getId: options.getId,
    rowLabel: options.rowLabel,
    entityPin: pin,
    reference: options.declaration.reference,
    plural: ENTITY_PLURALS[options.declaration.entity],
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
      <div className="sidebar-search-filter__options" role="group" aria-label="Group by">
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
        <div className="sidebar-search-filter__options" role="group" aria-label="Sort">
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

/** A capped section's Show more row: it shows the next rows, loading them first when its source pages them. */
function SidebarShowMore<T>({ row, disclosure }: {
  row: Extract<SidebarTreeRow<T>, { kind: 'more' }>;
  disclosure: SidebarDisclosure;
}): JSX.Element {
  const tree = useSidebarTreeRow();
  return (
    <button
      type="button"
      className="sidebar-group-node__show-more"
      disabled={row.loading}
      tabIndex={tree?.tabIndex}
      onClick={() => {
        if (row.next !== null) disclosure.reveal(row.section.key, row.next);
        if (row.fetch) row.paging?.onShowMore();
        if (row.firstNewKey !== null && row.next !== null) tree?.focusRow(row.firstNewKey);
      }}
      {...SIDEBAR_TREE_PRIMARY}
    >
      Show more
    </button>
  );
}

export type SidebarArrangedRowContext<T> = {
  /** Unique to the row's place: a row under several projects has one key per project. */
  key: string;
  section: SidebarItemSection<T>;
  pinned: boolean;
  /** The row's actions: Pin, then its overflow menu, named `menuLabel`, holding `commands` and then the category commands. */
  actions(commands?: readonly CommandMenuEntry[], menuLabel?: string): ReactNode;
  reorder?: SidebarReorderBinding;
  /** Dragging the row onto a category places it there. */
  drag?: SidebarDragSource;
};

/**
 * The arranged sidebar body as one windowed tree: Pinned, the categories, the Group-by header and its nodes, then the
 * ungrouped items, each header followed by its rows while it is expanded. Selecting a row by route or keyboard unfolds the
 * sections that hold it, shows it past its section's cap, and scrolls it into view.
 *
 * Where the declaration gives rows a reference, several rows can be selected: Command or Control toggles a row, Shift
 * extends a range by click or with Up and Down, Command or Control with A selects every shown row, and Escape goes
 * back to the selected row alone. Command or Control with C, or a row's Copy command, copies the selected rows'
 * references, separated by spaces.
 */
export function SidebarArrangedList<T>({
  arrangement,
  fold,
  renderRow,
  ariaLabel,
  selectedId,
  onSelect,
  nested,
  paging,
  projectHeading,
  settled = true,
  className,
  leading,
  testId,
  children,
  onSelectionChange,
}: {
  arrangement: SidebarArrangementState<T>;
  fold: SidebarFold;
  renderRow(row: T, context: SidebarArrangedRowContext<T>): ReactNode;
  ariaLabel: string;
  /** The selected entity's id: its row stays mounted, and selecting it reveals it. */
  selectedId: string | null;
  /** What keyboard navigation onto a row selects. */
  onSelect?(row: T): void;
  /** Rows nested under an item, such as a group's members. */
  nested?(row: T): SidebarTreeNesting | undefined;
  /** For a section the server pages, its total and its "show more". */
  paging?(section: SidebarItemSection<T>): SidebarSectionPaging | undefined;
  /** A project node's own controls: a hover action, its own detail, its overflow menu. */
  projectHeading?(projectId: string, label: string): Pick<SidebarGroupNodeHeaderProps, 'action' | 'selection' | 'overflow'>;
  /** Whether the rows have loaded, so that an empty list says it is empty; by default, they have. */
  settled?: boolean;
  className?: string;
  /** A row above Pinned, such as a leading action. */
  leading?: ReactNode;
  testId?: string;
  /** Content outside the rows, such as a view's own assistive text. */
  children?: ReactNode;
  /** Told the ids of the rows selected together whenever they change: several, or none while one row is selected alone. */
  onSelectionChange?(ids: readonly string[]): void;
}): JSX.Element {
  const {
    getId, rowLabel, reference, pins, pinReorder, projectReorder, projectIds, categories, sectionSorts, sections, groupLimit, disclosure, entityPin,
  } = arrangement;
  const hasLeading = leading !== undefined && leading !== null;
  const { rowPx, probe } = useSidebarRowPx();
  const rows = useMemo(() => flattenSidebarTree({
    sections, getId, expanded: (key) => fold.expanded(key), leading: hasLeading, rowPx, nested, paging,
    cap: { limit: groupLimit, shown: (key) => disclosure.shown(key, groupLimit) },
  }), [disclosure, fold, getId, groupLimit, hasLeading, rowPx, nested, paging, sections]);

  const path = useMemo(
    () => (selectedId === null ? null : sidebarTreePath({ sections, getId, nested, paging }, selectedId)),
    [getId, nested, paging, sections, selectedId],
  );
  const revealedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!path || revealedRef.current === selectedId) return;
    revealedRef.current = selectedId;
    for (const key of path.foldKeys) if (!fold.expanded(key)) fold.reveal(key);
    if (path.disclose) disclosure.reveal(path.disclose.sectionKey, path.disclose.count);
  }, [disclosure, fold, path, selectedId]);

  const [selection, setSelection] = useState<SidebarSelection>(NO_SIDEBAR_SELECTION);
  const referable = useMemo(() => {
    const byId = new Map<string, string>();
    if (reference) {
      for (const row of rows) {
        if (row.kind !== 'item') continue;
        const ref = reference(row.item);
        if (ref !== null) byId.set(getId(row.item), ref);
      }
    }
    return byId;
  }, [getId, reference, rows]);
  const order = useMemo(() => [...referable.keys()], [referable]);
  const selectedIds = selectedSidebarIds(selection, order, selectedId);
  const several = selection.ids.length > 0;
  const togetherKey = several ? selectedIds.join('\n') : '';
  const reportSelection = useRef(onSelectionChange);
  reportSelection.current = onSelectionChange;
  useEffect(() => {
    reportSelection.current?.(togetherKey === '' ? [] : togetherKey.split('\n'));
  }, [togetherKey]);
  const select = (gesture: SidebarSelectionGesture, id: string) => setSelection((current) => selectSidebarRow(current, gesture, id, order, selectedId));
  const copyReferences = (ids: readonly string[]) => {
    const text = ids.flatMap((id) => referable.get(id) ?? []).join(' ');
    if (text) void copyText(text).catch(() => undefined);
  };
  const copyCommand = (id: string): CommandMenuEntry[] => {
    if (!referable.has(id)) return [];
    const ids = selectedIds.includes(id) ? selectedIds : [id];
    return [{
      id: 'sidebar.copyReferences',
      title: ids.length > 1 ? `Copy ${ids.length} references` : 'Copy reference',
      enabled: true as const,
      run: () => copyReferences(ids),
    }];
  };
  const selectionKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (order.length === 0 || !(event.target as HTMLElement).matches('[data-sidebar-tree-primary]')) return;
    const command = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
    if (command && event.key.toLowerCase() === 'c' && selectedIds.length > 0) {
      event.preventDefault();
      copyReferences(selectedIds);
    } else if (command && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      setSelection((current) => ({ ids: order, anchor: current.anchor }));
    } else if (event.key === 'Escape' && several) {
      event.preventDefault();
      setSelection(NO_SIDEBAR_SELECTION);
    }
  };

  /** The row whose Pin was pressed, and the state it moves to: its Pin in the row's new place takes the focus. */
  const pinFocus = useRef<{ id: string; pinned: boolean } | null>(null);
  const itemRow = (section: SidebarItemSection<T>, item: T, key: string) => {
    const id = getId(item);
    const pinned = entityPin ? entityPin.pinned(item) : section.kind === 'pinned';
    const label = rowLabel(item);
    const pinActionRef = (element: HTMLButtonElement | null) => {
      if (!element || pinFocus.current?.id !== id || pinFocus.current.pinned !== pinned) return;
      pinFocus.current = null;
      element.focus({ preventScroll: true });
    };
    const rendered = renderRow(item, {
      key,
      section,
      pinned,
      actions: (commands = [], menuLabel = `Actions for ${label}`) => (
        <>
          <SidebarItemPinAction
            label={label}
            pressed={pinned}
            disabled={!entityPin && !pins.ready}
            actionRef={pinActionRef}
            onPress={() => {
              pinFocus.current = { id, pinned: !pinned };
              if (entityPin) entityPin.toggle(item); else pins.toggle(id);
            }}
          />
          <SidebarItemOverflowMenu label={menuLabel} commands={[...commands, ...copyCommand(id), ...categories.itemCommands(id)]} />
        </>
      ),
      reorder: pinned && !entityPin ? pinReorder.binding(id) : undefined,
      drag: pinned && !entityPin ? undefined : categories.dragSource(id),
    });
    if (!referable.has(id)) return rendered;
    return (
      <SidebarRowSelectionContext.Provider value={{ selected: several ? selection.ids.includes(id) : null, select: (gesture) => select(gesture, id) }}>
        {rendered}
      </SidebarRowSelectionContext.Provider>
    );
  };

  const sectionHeader = (section: SidebarHeaderSection<T>) => {
    const label = sidebarSectionLabel(section, arrangement.plural) ?? '';
    // A grouping header's menu and its nodes' menus sit close together, so each names what it sorts.
    const sortMenu = section.kind === 'grouping'
      ? [...sectionSorts.menu(section.key, `Sort ${arrangement.plural} by`), ...sectionSorts.groupMenu(section.groupBy)]
      : sectionSorts.menu(section.key, section.kind === 'group' ? `Sort ${label} by` : 'Sort by');
    const common = {
      id: `sidebar-${section.key.replace(/[^A-Za-z0-9_-]/g, '-')}`,
      label,
      expanded: fold.expanded(section.key),
      onToggle: () => fold.toggle(section.key),
    };
    const overflow = (menuLabel: string, commands: readonly CommandMenuEntry[] = []) => (
      commands.length + sortMenu.length === 0 ? undefined : { label: menuLabel, commands: [...commands, ...sortMenu] }
    );
    const props: SidebarGroupNodeHeaderProps = section.kind === 'category' ? (() => {
      const category = categories.list.find((candidate) => candidate.id === section.categoryId)!;
      return {
        ...common,
        presentation: 'category',
        reorder: categories.reorder.binding(category.id),
        drop: categories.dropTarget(category.id),
        overflow: overflow(`Category actions for ${category.label}`, categories.nodeCommands(category)),
      };
    })() : section.kind !== 'group' ? {
      ...common,
      presentation: 'category',
      overflow: overflow(`Actions for ${label}`),
    } : section.groupBy !== 'project' ? {
      ...common,
      presentation: 'nested',
      count: section.unloaded,
      overflow: overflow(`Actions for ${label}`, section.groupBy === TAG_GROUP_BY
        ? tagGroupCommands(section.value, (into) => fold.carry(section.key, sidebarGroupKey(TAG_GROUP_BY, into)))
        : []),
    } : (() => {
      const heading = projectHeading?.(section.value, section.label);
      return {
        ...common,
        presentation: 'folder',
        leadingIcon: <Icon name="projects" size={13} />,
        reorder: projectReorder.binding(section.value),
        ...heading,
        overflow: overflow(heading?.overflow?.label ?? `Project actions for ${section.label}`, heading?.overflow?.commands),
      };
    })();
    return (
      <div className={sidebarGroupNodeClassName(props)}>
        <SidebarGroupNodeHeader {...props} />
      </div>
    );
  };

  const render = (row: SidebarTreeRow<T>): ReactNode => {
    switch (row.kind) {
      case 'leading': return leading;
      case 'empty': return settled ? <div className="sidebar-tree__empty">No {arrangement.plural} to show</div> : null;
      case 'section': return sectionHeader(row.section);
      case 'item': return itemRow(row.section, row.item, row.key);
      case 'node': return row.node.render();
      case 'more': return <SidebarShowMore row={row} disclosure={disclosure} />;
    }
  };
  const categoryOfRow = (row: SidebarTreeRow<T>) => (
    (row.kind === 'item' || row.kind === 'section') && row.section.kind === 'category' ? row.section.categoryId : null
  );

  return (
    <SidebarTree
      rows={rows}
      ariaLabel={ariaLabel}
      fold={fold}
      selectedKey={path?.key ?? null}
      className={className}
      testId={testId}
      renderRow={render}
      rowAttributes={(row) => {
        const categoryId = categoryOfRow(row);
        const selected = row.kind === 'item' && referable.has(getId(row.item)) ? { 'aria-selected': selectedIds.includes(getId(row.item)) } : undefined;
        return categoryId === null ? selected : { ...categories.dropTarget(categoryId).handlers, ...selected };
      }}
      activate={(row) => {
        if (row.kind === 'item') {
          setSelection(NO_SIDEBAR_SELECTION);
          onSelect?.(row.item);
        }
        if (row.kind === 'node') row.node.select?.();
      }}
      extend={order.length === 0 ? undefined : (row) => {
        if (row.kind === 'item' && referable.has(getId(row.item))) select('range', getId(row.item));
      }}
      containerAttributes={{
        ...categories.dropTarget(null).handlers,
        'aria-multiselectable': order.length > 0 ? true : undefined,
        onKeyDown: selectionKeys,
      }}
    >
      {probe}
      {projectIds.length > 0 ? projectReorder.assistive : null}
      {sections.some((section) => section.kind === 'pinned') ? pinReorder.assistive : null}
      {sections.some((section) => section.kind === 'category') ? categories.reorder.assistive : null}
      {children}
    </SidebarTree>
  );
}
