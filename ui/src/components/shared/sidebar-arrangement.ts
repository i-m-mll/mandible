import type { SidebarCategory } from '../../api';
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

export type SidebarItemSection<T> =
  | { kind: 'pinned'; key: 'pinned'; rows: T[] }
  /** A category the user made, which holds the items they placed in it. */
  | { kind: 'category'; key: `category:${string}`; categoryId: string; label: string; rows: T[] }
  /** A node produced by grouping: a project, or one value of the grouping field. */
  | { kind: 'group'; key: string; label: string; projectId: string | null; rows: T[] }
  /** Items with no group, which follow the group nodes. */
  | { kind: 'rest'; key: 'rest'; rows: T[] };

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
}): { sections: SidebarItemSection<T>[]; rest: T[] } {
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
  const sections: SidebarItemSection<T>[] = pinned.length > 0 ? [{ kind: 'pinned', key: 'pinned', rows: pinned }] : [];
  for (const category of categories) {
    const rows = placed.get(category.id) ?? [];
    if (rows.length === 0 && input.filtered) continue;
    sections.push({ kind: 'category', key: `category:${category.id}`, categoryId: category.id, label: category.label, rows });
  }
  return { sections, rest };
}

/**
 * Arrange a view's items: its curated sections, Pinned and then the categories; then one node per group, in the
 * shared project order for projects and in declared order for an enum field; then the items with no group. Each row
 * keeps the order it came in within its section, except in Pinned.
 */
export function arrangeSidebarItems<T>(input: SidebarArrangementInput<T>): SidebarItemSection<T>[] {
  const { sections, rest: unpinned } = curatedSidebarSections(input);

  const field = input.groupBy.startsWith('field:')
    ? input.fields?.find((candidate) => `field:${candidate.key}` === input.groupBy) ?? null
    : null;
  const groupsOf = input.groupBy === 'project'
    ? (row: T) => [...new Set(input.projects(row))]
    : field
      ? (row: T) => fieldValues(field, row)
      : null;
  if (!groupsOf) {
    if (unpinned.length > 0) sections.push({ kind: 'rest', key: 'rest', rows: unpinned });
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
  for (const group of ordered) {
    const project = input.groupBy === 'project';
    sections.push({
      kind: 'group',
      key: `${project ? 'project' : input.groupBy}:${group}`,
      label: project ? input.projectLabel(group) : field ? fieldValueLabel(field, group) : group,
      projectId: project ? group : null,
      rows: members.get(group)!,
    });
  }
  if (rest.length > 0) sections.push({ kind: 'rest', key: 'rest', rows: rest });
  return sections;
}

/** Each row of `sections` with the key that is unique to its place, in display order. */
export function sidebarSectionRows<T>(
  sections: readonly SidebarItemSection<T>[],
  getId: (row: T) => string,
  expanded: (section: SidebarItemSection<T>) => boolean = () => true,
): Array<{ key: string; row: T; section: SidebarItemSection<T> }> {
  return sections.flatMap((section) => (expanded(section)
    ? section.rows.map((row) => ({ key: `${section.key}/${getId(row)}`, row, section }))
    : []));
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
