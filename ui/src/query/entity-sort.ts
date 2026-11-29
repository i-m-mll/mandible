import type { EntityDeclaration, EntityField } from '../types/entity-metadata';

export type SortDirection = 'asc' | 'desc';

/** A list's order: the view's own order, or one sortable field in a direction. */
export type EntitySort = 'natural' | `${string}:${SortDirection}`;

/** A Sort choice, and the direction it starts in: names A to Z, quantities and times largest first. */
export type EntitySortOption = { key: string; label: string; initial: SortDirection };

type SortDeclaration<Row> = Pick<EntityDeclaration<Row>, 'fields' | 'naturalOrder' | 'defaultSort'>;

/** The Sort choices of a declaration: its natural order where it has one, then each sortable field. */
export function entitySortOptions<Row>(declaration: SortDeclaration<Row>): EntitySortOption[] {
  return [
    ...(declaration.naturalOrder === undefined ? [] : [{ key: 'natural', label: declaration.naturalOrder, initial: 'asc' as const }]),
    ...declaration.fields.filter((field) => field.sort).map((field) => ({
      key: field.key,
      label: field.label,
      initial: field.type === 'text' || field.type === 'enum' ? 'asc' as const : 'desc' as const,
    })),
  ];
}

export function entitySortKey(sort: EntitySort): string {
  return sort === 'natural' ? 'natural' : sort.slice(0, sort.lastIndexOf(':'));
}

export function entitySortDirection(sort: EntitySort): SortDirection {
  return sort.endsWith(':asc') ? 'asc' : 'desc';
}

/** A stored or typed sort read against a declaration, or null when the declaration does not offer it. */
export function offeredEntitySort<Row>(declaration: SortDeclaration<Row>, value: unknown): EntitySort | null {
  if (typeof value !== 'string') return null;
  const options = entitySortOptions(declaration);
  if (value === 'natural') return options.some((option) => option.key === 'natural') ? 'natural' : null;
  const match = /^(.+):(asc|desc)$/.exec(value);
  return match && match[1] !== 'natural' && options.some((option) => option.key === match[1]) ? value as EntitySort : null;
}

/** A stored or typed sort read against a declaration; anything it does not offer is its default. */
export function normalizeEntitySort<Row>(declaration: SortDeclaration<Row>, value: unknown): EntitySort {
  return offeredEntitySort(declaration, value) ?? declaration.defaultSort;
}

/** The sort a Sort option selects: the natural order, or the field in its current direction, else its initial one. */
export function entitySortFor(option: EntitySortOption, current: EntitySort): EntitySort {
  if (option.key === 'natural') return 'natural';
  return `${option.key}:${entitySortKey(current) === option.key ? entitySortDirection(current) : option.initial}`;
}

function compareValues(left: unknown, right: unknown, field: EntityField<unknown>): number {
  if (field.type === 'enum') {
    return field.values.indexOf(left as string) - field.values.indexOf(right as string);
  }
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  return String(left).localeCompare(String(right), undefined, { sensitivity: 'base', numeric: true });
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
}

/** `rows` in the sort's order, keeping their given order among equals and putting rows without a value last. */
export function sortEntityRows<Row>(
  declaration: Pick<EntityDeclaration<Row>, 'fields'>,
  sort: EntitySort,
  rows: readonly Row[],
): readonly Row[] {
  if (sort === 'natural') return rows;
  const key = entitySortKey(sort);
  const field = declaration.fields.find((candidate) => candidate.key === key && candidate.sort);
  if (!field) return rows;
  const sign = entitySortDirection(sort) === 'asc' ? 1 : -1;
  const keyed = rows.map((row, index) => {
    const value = field.value(row);
    return { row, index, value: Array.isArray(value) ? value[0] : value };
  });
  keyed.sort((left, right) => {
    const leftEmpty = isEmpty(left.value);
    const rightEmpty = isEmpty(right.value);
    if (leftEmpty || rightEmpty) return Number(leftEmpty) - Number(rightEmpty) || left.index - right.index;
    return sign * compareValues(left.value, right.value, field as EntityField<unknown>) || left.index - right.index;
  });
  return keyed.map((entry) => entry.row);
}
