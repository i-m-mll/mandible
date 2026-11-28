import type { EntityDeclaration, EnumField } from '../types/entity-metadata';

/**
 * A list's search query, parsed against an entity declaration: free text plus
 * the selected values of each filterable field, keyed by the field's token key.
 */
export type EntityFilter = {
  text: string;
  values: Readonly<Record<string, readonly string[]>>;
};

/** The fields a query's `key:value` tokens can constrain. */
export function filterFields<Row>(declaration: EntityDeclaration<Row>): EnumField<Row>[] {
  return declaration.fields.filter((field): field is EnumField<Row> => field.type === 'enum' && field.filter);
}

function acceptsOne<Row>(field: EnumField<Row>, value: string | undefined): value is string {
  return value !== undefined && (value === field.any || field.values.includes(value));
}

/**
 * Parse `key:value[,value]` tokens for the declaration's filterable fields and
 * keep every other token as free text. A one-value field takes the first value
 * of its last valid token and ignores invalid ones; a many-value field gathers
 * the values of all its tokens.
 */
export function parseEntityFilter<Row>(declaration: EntityDeclaration<Row>, query: string): EntityFilter {
  const fields = new Map(filterFields(declaration).map((field) => [field.key, field]));
  const text: string[] = [];
  const values: Record<string, string[]> = {};
  for (const token of query.trim().split(/\s+/).filter(Boolean)) {
    const match = token.match(/^([a-z]+):(.+)$/i);
    const field = match ? fields.get(match[1].toLowerCase()) : undefined;
    if (!match || !field) {
      text.push(token);
      continue;
    }
    const tokenValues = match[2].split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
    if (field.select === 'one') {
      if (acceptsOne(field, tokenValues[0])) values[field.key] = [tokenValues[0]];
      continue;
    }
    values[field.key] = [...new Set([...(values[field.key] ?? []), ...tokenValues])];
  }
  return { text: text.join(' '), values };
}

/** The query that parses back to `filter`: its text, then one token per constrained field in declaration order. */
export function formatEntityFilter<Row>(declaration: EntityDeclaration<Row>, filter: EntityFilter): string {
  const tokens = [filter.text.trim()].filter(Boolean);
  for (const field of filterFields(declaration)) {
    const selected = filter.values[field.key] ?? [];
    if (selected.length > 0) tokens.push(`${field.key}:${selected.join(',')}`);
  }
  return tokens.join(' ');
}

/** Replace one field's selected values in a query, leaving the rest of it as it was parsed. */
export function withFieldValues<Row>(
  declaration: EntityDeclaration<Row>,
  query: string,
  key: string,
  selected: readonly string[],
): string {
  const filter = parseEntityFilter(declaration, query);
  return formatEntityFilter(declaration, { ...filter, values: { ...filter.values, [key]: selected } });
}

/** Add a value to a many-value field's selection, or remove it when already selected. */
export function toggleFieldValue<Row>(
  declaration: EntityDeclaration<Row>,
  query: string,
  key: string,
  value: string,
): string {
  const current = parseEntityFilter(declaration, query).values[key] ?? [];
  const next = current.includes(value) ? current.filter((entry) => entry !== value) : [...current, value];
  return withFieldValues(declaration, query, key, next);
}

/** Whether a row satisfies every field constraint and contains the free text in one of its search strings. */
export function matchesEntityFilter<Row>(declaration: EntityDeclaration<Row>, filter: EntityFilter, row: Row): boolean {
  for (const field of filterFields(declaration)) {
    const selected = filter.values[field.key] ?? [];
    if (selected.length === 0 || (field.any !== undefined && selected[0] === field.any)) continue;
    const value = field.value(row);
    if (value === null || !selected.includes(value)) return false;
  }
  const needle = filter.text.trim().toLowerCase();
  return !needle || declaration.search(row).some((value) => value?.toLowerCase().includes(needle));
}
