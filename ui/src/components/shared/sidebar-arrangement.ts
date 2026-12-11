import type { SidebarCategory, SidebarSectionSort } from '../../api';
import { offeredEntitySort, sortEntityRows, type EntitySort } from '../../query/entity-sort';
import { fieldValueLabel, type EntityDeclaration, type EntityField } from '../../types/entity-metadata';
import { reconcileSidebarOrder } from './sidebar-order';

/** How a view arranges the items it has not pinned: in one list, by project, or by a field the entity declares. */
export type SidebarGroupBy = 'none' | 'project' | `field:${string}`;

export type SidebarGroupByOption = { value: SidebarGroupBy; label: string };

/** The Group-by choices a view offers: None, Project where the entity has projects, and each field declared for grouping. */
export function sidebarGroupByOptions<Row>(
  declaration: Pick<EntityDeclaration<Row>, 'fields' | 'projects'>,
): SidebarGroupByOption[] {
  return [
    { value: 'none', label: 'None' },
    ...declaration.projects ? [{ value: 'project' as const, label: 'Project' }] : [],
    ...declaration.fields.filter((field) => field.group)
      .map((field) => ({ value: `field:${field.key}` as const, label: field.label })),
  ];
}

export function normalizeSidebarGroupBy(value: unknown, options: readonly SidebarGroupByOption[]): SidebarGroupBy {
  const match = options.find((option) => option.value === value);
  if (match) return match.value;
  return options.some((option) => option.value === 'project') ? 'project' : 'none';
}

/** A node produced by grouping: a project, or one value of the grouping field; `value` is the project id or field value. */
export type SidebarGroupSection<T> = {
  kind: 'group'; key: string; label: string; groupBy: Exclude<SidebarGroupBy, 'none'>; value: string; rows: T[];
  /** The number of rows the group holds that are not loaded, which its node shows in place of rows. */
  unloaded?: number;
};

/**
 * A section that holds rows. The items no curated section or group holds are `rest`, headed only when a section
 * precedes them: "Ungrouped" while a grouping is active, and the entity plural under Group by None.
 */
export type SidebarItemSection<T> =
  | { kind: 'pinned'; key: 'pinned'; rows: T[] }
  /** A category the user made, which holds the items they placed in it. */
  | { kind: 'category'; key: `category:${string}`; categoryId: string; label: string; rows: T[] }
  | SidebarGroupSection<T>
  | { kind: 'rest'; key: 'rest'; heading: 'ungrouped' | 'entities' | null; rows: T[] };

/** The Group-by result: one header, named after the grouping, over its group nodes. */
export type SidebarGroupingSection<T> = {
  kind: 'grouping';
  key: `grouping:${SidebarGroupBy}`;
  groupBy: Exclude<SidebarGroupBy, 'none'>;
  label: string;
  groups: SidebarGroupSection<T>[];
};

/** A top-level section of an arranged sidebar: Pinned, each category, the grouping, then the rest. */
export type SidebarArrangedSection<T> = Exclude<SidebarItemSection<T>, { kind: 'group' }> | SidebarGroupingSection<T>;

/** The sections that hold rows, in display order: a grouping contributes its groups. */
export function sidebarRowSections<T>(sections: readonly SidebarArrangedSection<T>[]): SidebarItemSection<T>[] {
  return sections.flatMap((section): SidebarItemSection<T>[] => (section.kind === 'grouping' ? section.groups : [section]));
}

/** `sections` with each row-holding section's rows replaced by `rows(section)`. */
export function mapSidebarSectionRows<T>(
  sections: readonly SidebarArrangedSection<T>[],
  rows: (section: SidebarItemSection<T>) => T[],
): SidebarArrangedSection<T>[] {
  return sections.map((section) => (section.kind === 'grouping'
    ? { ...section, groups: section.groups.map((group) => ({ ...group, rows: rows(group) })) }
    : { ...section, rows: rows(section) }));
}

/** The first row the arrangement lists. */
export function firstSidebarRow<T>(sections: readonly SidebarArrangedSection<T>[]): T | undefined {
  return sidebarRowSections(sections).find((section) => section.rows.length > 0)?.rows[0];
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The header label of a section, or null for one shown without a header; `plural` names the view's entities. */
export function sidebarSectionLabel(
  section: SidebarArrangedSection<unknown> | SidebarItemSection<unknown>,
  plural: string,
): string | null {
  switch (section.kind) {
    case 'pinned': return 'Pinned';
    case 'category':
    case 'group':
    case 'grouping': return section.label;
    case 'rest': return section.heading === 'ungrouped' ? 'Ungrouped' : section.heading === 'entities' ? capitalized(plural) : null;
  }
}

export type SidebarArrangementInput<T> = {
  rows: readonly T[];
  getId(row: T): string;
  /** The ids pinned in this view, in the user's order. */
  pinnedIds: readonly string[];
  /** This view's categories, in the user's order. */
  categories?: readonly SidebarCategory[];
  /** Whether a search or filter narrows the rows; an empty category then hides. */
  filtered?: boolean;
  groupBy: SidebarGroupBy;
  /** The projects of a row: none, one, or several. A row with several shows under each. */
  projects(row: T): readonly string[];
  /** The fields a `field:` grouping reads. */
  fields?: readonly EntityField<T>[];
  projectOrder: readonly string[];
  projectLabel(projectId: string): string;
  /** Groups of the current Group-by, project ids or field values, whose node shows even while no row is in them. */
  emptyGroups?: readonly string[];
  /**
   * Groups of the current Group-by whose rows are not loaded, with how many they hold: each shows with that count while
   * none of its rows is loaded, and not at all at zero.
   */
  unloadedGroups?: Readonly<Record<string, number>>;
  /** The order of the group nodes: by name, else the project order or the field's declared order. */
  groupOrder?: SidebarGroupOrder | null;
};

function fieldValues<T>(field: EntityField<T>, row: T): string[] {
  const value = field.value(row);
  if (Array.isArray(value)) return [...new Set(value as readonly string[])];
  if (value === null || value === undefined || value === '') return [];
  return [String(value)];
}

/** The category of each item a view's categories place. */
export function sidebarCategoryOf(categories: readonly SidebarCategory[]): ReadonlyMap<string, string> {
  return new Map(categories.flatMap((category) => category.itemIds.map((id) => [id, category.id] as const)));
}

/**
 * The curated sections of a view: Pinned, holding the pinned rows in pin order and shown only when non-empty, then
 * each category in the user's order. A category shows while nothing narrows the rows, even when empty, since it is a
 * drop target; under a search or filter it shows only with a matching row. A pinned row is in Pinned only. Returns
 * the sections and the rows they do not hold.
 */
export function curatedSidebarSections<T>(input: {
  rows: readonly T[];
  getId(row: T): string;
  pinnedIds: readonly string[];
  categories?: readonly SidebarCategory[];
  filtered?: boolean;
}): { sections: SidebarArrangedSection<T>[]; rest: T[] } {
  const pinOrder = new Map(input.pinnedIds.map((id, index) => [id, index]));
  const categories = input.categories ?? [];
  const categoryOf = sidebarCategoryOf(categories);
  const pinned: T[] = [];
  const placed = new Map<string, T[]>();
  const rest: T[] = [];
  for (const row of input.rows) {
    const id = input.getId(row);
    const category = categoryOf.get(id);
    if (pinOrder.has(id)) pinned.push(row);
    else if (category !== undefined) {
      const list = placed.get(category);
      if (list) list.push(row); else placed.set(category, [row]);
    } else rest.push(row);
  }
  pinned.sort((left, right) => pinOrder.get(input.getId(left))! - pinOrder.get(input.getId(right))!);
  const sections: SidebarArrangedSection<T>[] = pinned.length > 0 ? [{ kind: 'pinned', key: 'pinned', rows: pinned }] : [];
  for (const category of categories) {
    const rows = placed.get(category.id) ?? [];
    if (rows.length === 0 && input.filtered) continue;
    sections.push({ kind: 'category', key: `category:${category.id}`, categoryId: category.id, label: category.label, rows });
  }
  return { sections, rest };
}

/**
 * Arrange a view's items: its curated sections, Pinned and then the categories; then, under a grouping, one header
 * over one node per group, in the shared project order for projects and in declared order for an enum field; then the
 * items with no group. Each row keeps the order it came in within its section, except in Pinned, which takes pin order;
 * `orderSidebarSections` then applies each section's order.
 */
export function arrangeSidebarItems<T>(input: SidebarArrangementInput<T>): SidebarArrangedSection<T>[] {
  const { sections, rest: unpinned } = curatedSidebarSections(input);

  const field = input.groupBy.startsWith('field:')
    ? input.fields?.find((candidate) => `field:${candidate.key}` === input.groupBy) ?? null
    : null;
  const groupsOf = input.groupBy === 'project'
    ? (row: T) => [...new Set(input.projects(row))]
    : field
      ? (row: T) => fieldValues(field, row)
      : null;
  if (!groupsOf || input.groupBy === 'none') {
    const heading = sections.length > 0 ? 'entities' : null;
    if (unpinned.length > 0) sections.push({ kind: 'rest', key: 'rest', heading, rows: unpinned });
    return sections;
  }

  const members = new Map<string, T[]>();
  const rest: T[] = [];
  for (const row of unpinned) {
    const groups = groupsOf(row);
    if (groups.length === 0) rest.push(row);
    for (const group of groups) {
      const list = members.get(group);
      if (list) list.push(row); else members.set(group, [row]);
    }
  }
  for (const group of input.emptyGroups ?? []) if (!members.has(group)) members.set(group, []);
  const unloaded = new Map(Object.entries(input.unloadedGroups ?? {}).filter(([group, count]) => count > 0 && !members.has(group)));
  for (const group of unloaded.keys()) members.set(group, []);
  const present = [...members.keys()];
  const ordered = input.groupBy === 'project'
    ? reconcileSidebarOrder(
      present.sort((left, right) => input.projectLabel(left).localeCompare(input.projectLabel(right))),
      input.projectOrder,
    )
    : field?.type === 'enum'
      ? field.values.filter((value) => members.has(value))
        .concat(present.filter((value) => !field.values.includes(value)).sort())
      : present.sort((left, right) => left.localeCompare(right));
  const project = input.groupBy === 'project';
  const groupBy = input.groupBy as Exclude<SidebarGroupBy, 'none'>;
  const groups = ordered.map((group): SidebarGroupSection<T> => ({
    kind: 'group',
    key: sidebarGroupKey(groupBy, group),
    label: project ? input.projectLabel(group) : field ? fieldValueLabel(field, group) : group,
    groupBy,
    value: group,
    rows: members.get(group)!,
    ...unloaded.has(group) ? { unloaded: unloaded.get(group)! } : {},
  }));
  if (input.groupOrder) {
    const direction = input.groupOrder === 'name:desc' ? -1 : 1;
    groups.sort((left, right) => direction * left.label.localeCompare(right.label, undefined, { sensitivity: 'base', numeric: true }));
  }
  if (groups.length > 0) {
    sections.push({
      kind: 'grouping', key: `grouping:${input.groupBy}`, groupBy, label: project ? 'Projects' : field!.label, groups,
    });
  }
  if (rest.length > 0) sections.push({ kind: 'rest', key: 'rest', heading: sections.length > 0 ? 'ungrouped' : null, rows: rest });
  return sections;
}

/** The key of the node of one group: a project, or one value of the grouping field. */
export function sidebarGroupKey(groupBy: Exclude<SidebarGroupBy, 'none'>, group: string): string {
  return `${groupBy === 'project' ? 'project' : groupBy}:${group}`;
}

/** The order of a section's rows: a sort, or `manual`, Pinned's stored pin order. */
export type SidebarSectionOrder = EntitySort | 'manual';

/** A view's own per-section order choices, by section key. */
export type SidebarSectionSorts = Readonly<Record<string, SidebarSectionOrder>>;

/** The order of a grouping's nodes, when not their project order or declared order. */
export type SidebarGroupOrder = 'name:asc' | 'name:desc';

/** The stored key of a view's own Sort, the root of its order choices. */
export const SIDEBAR_VIEW_SORT_KEY = 'view';

/** The stored key of the order of a grouping's nodes. */
export function sidebarGroupOrderKey(groupBy: Exclude<SidebarGroupBy, 'none'>): `groups:${string}` {
  return `groups:${groupBy}`;
}

/**
 * A view's stored order choices read against its declaration: the view's Sort, each section's own order, and the
 * order of each grouping's nodes. A sort the declaration no longer offers, or `manual` outside Pinned, is absent.
 */
export type SidebarViewOrder = {
  view: EntitySort | null;
  sections: SidebarSectionSorts;
  groups: Readonly<Record<string, SidebarGroupOrder>>;
};

export function readSidebarViewOrder<Row>(
  declaration: Pick<EntityDeclaration<Row>, 'fields' | 'naturalOrder' | 'defaultSort'>,
  stored: Readonly<Record<string, SidebarSectionSort>> | undefined,
): SidebarViewOrder {
  const sections: Record<string, SidebarSectionOrder> = {};
  const groups: Record<string, SidebarGroupOrder> = {};
  let view: EntitySort | null = null;
  for (const [key, choice] of Object.entries(stored ?? {})) {
    if (key === SIDEBAR_VIEW_SORT_KEY) {
      view = offeredEntitySort(declaration, choice);
    } else if (key.startsWith('groups:')) {
      if (choice === 'name:asc' || choice === 'name:desc') groups[key.slice('groups:'.length)] = choice;
    } else {
      const order = choice === 'manual' ? (key === 'pinned' ? 'manual' : null) : offeredEntitySort(declaration, choice);
      if (order !== null) sections[key] = order;
    }
  }
  return { view, sections, groups };
}

/**
 * `stored` with the choice at `key` set, or removed for `null`. A choice covers everything beneath it, so it removes
 * the choices there: the view's Sort removes every section's but Pinned's, and a grouping header's removes its groups'.
 * The order of group nodes is not beneath either.
 */
export function withSidebarOrderChoice(
  stored: Readonly<Record<string, SidebarSectionSort>>,
  key: string,
  choice: SidebarSectionSort | null,
): Record<string, SidebarSectionSort> {
  const beneath = key === SIDEBAR_VIEW_SORT_KEY
    ? (candidate: string) => candidate !== 'pinned' && !candidate.startsWith('groups:')
    : key.startsWith('grouping:')
      ? (candidate: string) => candidate.startsWith(sidebarGroupKey(key.slice('grouping:'.length) as Exclude<SidebarGroupBy, 'none'>, ''))
      : () => false;
  const kept = Object.fromEntries(Object.entries(stored).filter(([candidate]) => candidate !== key && !beneath(candidate)));
  return choice === null ? kept : { ...kept, [key]: choice };
}

/**
 * The order a section's rows take: its own choice, else its header's (a group under the grouping header), else the
 * view's Sort. Pinned's default is its stored pin order.
 */
export function resolveSidebarSectionOrder(
  choices: SidebarSectionSorts,
  viewSort: EntitySort,
  groupBy: SidebarGroupBy,
  key: string,
): SidebarSectionOrder {
  const own = choices[key];
  if (own !== undefined) return own;
  if (key === 'pinned') return 'manual';
  if (groupBy !== 'none' && key.startsWith(sidebarGroupKey(groupBy, ''))) return choices[`grouping:${groupBy}`] ?? viewSort;
  return viewSort;
}

/** `sections` with each section's rows in the order `order` gives its key; `manual` keeps the arranged order. */
export function orderSidebarSections<T>(
  sections: readonly SidebarArrangedSection<T>[],
  declaration: Pick<EntityDeclaration<T>, 'fields'>,
  order: (key: string) => SidebarSectionOrder,
): SidebarArrangedSection<T>[] {
  return mapSidebarSectionRows(sections, (section) => {
    const resolved = order(section.key);
    return resolved === 'manual' ? section.rows : [...sortEntityRows(declaration, resolved, section.rows)];
  });
}

/** `ids` with `id` pinned last, or with it removed. */
export function togglePinnedId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((candidate) => candidate !== id) : [...ids, id];
}

/** `categories` with `itemId` placed last in `categoryId`, or in no category when it is null. */
export function placeInSidebarCategory(
  categories: readonly SidebarCategory[],
  itemId: string,
  categoryId: string | null,
): SidebarCategory[] {
  return categories.map((category) => {
    const itemIds = category.itemIds.filter((id) => id !== itemId);
    return { ...category, itemIds: category.id === categoryId ? [...itemIds, itemId] : itemIds };
  });
}
