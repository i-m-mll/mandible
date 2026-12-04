import type { EntityDeclaration, EntityField } from '../types/entity-metadata';

/**
 * A field a list's query can constrain with `key:value[,value]` tokens. Closed fields take only their declared
 * values; open fields take any value the rows hold.
 */
export type QueryField<Row> = {
  key: string;
  label: string;
  domain: 'closed' | 'open';
  /** A closed field's values, in declared order. */
  values: readonly string[];
  select: 'one' | 'many';
  /** A token value that selects every row. */
  any?: 'all';
  /** The value in effect while the query has no token for the field. */
  default?: string;
  /** How a menu names each value; a value without one is named by its spelling. */
  valueLabels: Readonly<Record<string, string>>;
  /** Whether a selected value need only occur within the row's value. */
  contains: boolean;
  value(row: Row): readonly string[];
};

/** A declaration read as a query language: its filterable fields, every entity's `project` field, and its search text. */
export type EntityQueryModel<Row> = {
  fields: readonly QueryField<Row>[];
  search(row: Row): readonly (string | null | undefined)[];
};

/**
 * A list's search query, parsed against a query model: free text plus the selected values of each field, keyed by
 * the field's token key.
 */
export type EntityFilter = {
  text: string;
  values: Readonly<Record<string, readonly string[]>>;
};

/** The `project:` token value of a project's display name. */
export function projectToken(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, '-');
}

function strings(value: string | number | readonly string[] | null): readonly string[] {
  if (value === null) return [];
  if (Array.isArray(value)) return value as readonly string[];
  const text = String(value);
  return text ? [text] : [];
}

function queryField<Row>(field: EntityField<Row>): QueryField<Row> | null {
  if (!field.filter) return null;
  const value = (row: Row) => strings(field.value(row) as string | number | readonly string[] | null);
  if (field.type === 'enum') {
    return {
      key: field.key, label: field.label, domain: 'closed', values: field.values, select: field.select,
      any: field.any, default: field.default, valueLabels: field.valueLabels ?? {}, contains: false, value,
    };
  }
  return {
    key: field.key, label: field.label, domain: 'open', values: [], valueLabels: {}, select: (field.type === 'text' || field.type === 'tags' ? field.select : undefined) ?? 'many',
    contains: (field.type === 'text' || field.type === 'tags') && field.match === 'contains', value,
  };
}

/** The query language of a declaration. `projectLabel` names the projects its `project:` tokens refer to. */
export function entityQueryModel<Row>(
  declaration: Pick<EntityDeclaration<Row>, 'fields' | 'projects' | 'search'>,
  projectLabel: (projectId: string) => string = (id) => id,
): EntityQueryModel<Row> {
  const projects = declaration.projects;
  const project: QueryField<Row>[] = projects ? [{
    key: 'project', label: 'Project', domain: 'open', values: [], valueLabels: {}, select: 'many', contains: false,
    value: (row) => projects(row).map((id) => projectToken(projectLabel(id))),
  }] : [];
  return {
    fields: [...declaration.fields.flatMap((field) => queryField(field) ?? []), ...project],
    search: declaration.search,
  };
}

function closedValue<Row>(field: QueryField<Row>, value: string): string | null {
  const lower = value.toLowerCase();
  if (field.any !== undefined && field.any.toLowerCase() === lower) return field.any;
  return field.values.find((candidate) => candidate.toLowerCase() === lower) ?? null;
}

const TOKEN = /^([a-z]+):(.+)$/i;

/**
 * Parse `key:value[,value]` tokens for the model's fields and keep every other token as free text. A one-value
 * field takes the first value of its last valid token and ignores invalid ones; a many-value field gathers the
 * values of all its tokens. Closed values take their declared spelling; open values keep the case they were typed in.
 */
export function parseEntityFilter<Row>(model: EntityQueryModel<Row>, query: string): EntityFilter {
  const fields = new Map(model.fields.map((field) => [field.key, field]));
  const text: string[] = [];
  const values: Record<string, string[]> = {};
  for (const token of query.trim().split(/\s+/).filter(Boolean)) {
    const match = token.match(TOKEN);
    const field = match ? fields.get(match[1].toLowerCase()) : undefined;
    if (!match || !field) {
      text.push(token);
      continue;
    }
    const typed = match[2].split(',').map((part) => part.trim()).filter(Boolean);
    const accepted = field.domain === 'closed'
      ? typed.flatMap((value) => closedValue(field, value) ?? [])
      : typed;
    if (field.select === 'one') {
      const first = typed[0] === undefined ? null : field.domain === 'closed' ? closedValue(field, typed[0]) : typed[0];
      if (first !== null) values[field.key] = [first];
      continue;
    }
    values[field.key] = [...new Set([...(values[field.key] ?? []), ...accepted])];
  }
  return { text: text.join(' '), values };
}

/** The values a field selects: its token's, else its default. */
export function selectedValues<Row>(field: QueryField<Row>, filter: EntityFilter): readonly string[] {
  const selected = filter.values[field.key] ?? [];
  return selected.length > 0 ? selected : field.default === undefined ? [] : [field.default];
}

/** The query that parses back to `filter`: its text, then one token per field it constrains, in model order. */
export function formatEntityFilter<Row>(model: EntityQueryModel<Row>, filter: EntityFilter): string {
  const tokens = [filter.text.trim()].filter(Boolean);
  for (const field of model.fields) {
    const selected = filter.values[field.key] ?? [];
    if (selected.length === 0 || (field.select === 'one' && selected[0] === field.default)) continue;
    tokens.push(`${field.key}:${selected.join(',')}`);
  }
  return tokens.join(' ');
}

/** Replace one field's selected values in a query, leaving the rest of it as it was parsed. */
export function withFieldValues<Row>(
  model: EntityQueryModel<Row>,
  query: string,
  key: string,
  selected: readonly string[],
): string {
  const filter = parseEntityFilter(model, query);
  return formatEntityFilter(model, { ...filter, values: { ...filter.values, [key]: selected } });
}

/** The query with each selected value of the `key` field that `aliases` maps elsewhere replaced by its target. */
export function withAliasesResolved<Row>(
  model: EntityQueryModel<Row>,
  query: string,
  key: string,
  aliases: ReadonlyMap<string, string>,
): string {
  const current = parseEntityFilter(model, query).values[key] ?? [];
  if (!current.some((value) => aliases.has(value))) return query;
  return withFieldValues(model, query, key, [...new Set(current.map((value) => aliases.get(value) ?? value))]);
}

/** Add a value to a many-value field's selection, or remove it when already selected. */
export function toggleFieldValue<Row>(model: EntityQueryModel<Row>, query: string, key: string, value: string): string {
  const current = parseEntityFilter(model, query).values[key] ?? [];
  const next = current.includes(value) ? current.filter((entry) => entry !== value) : [...current, value];
  return withFieldValues(model, query, key, next);
}

/** The query's free text alone, with every field back at its default. */
export function clearEntityFilter<Row>(model: EntityQueryModel<Row>, query: string): string {
  return parseEntityFilter(model, query).text;
}

/** How many fields the query holds away from their defaults. */
export function constrainedFieldCount<Row>(model: EntityQueryModel<Row>, filter: EntityFilter): number {
  return model.fields.filter((field) => {
    const selected = selectedValues(field, filter);
    return selected.length > 0 && selected[0] !== field.default && selected[0] !== field.any;
  }).length;
}

function fieldMatches<Row>(field: QueryField<Row>, selected: readonly string[], row: Row): boolean {
  if (selected.length === 0 || (field.any !== undefined && selected[0] === field.any)) return true;
  const values = field.value(row);
  if (field.domain === 'closed') return values.some((value) => selected.includes(value));
  const wanted = selected.map((value) => value.toLowerCase());
  return values.some((value) => {
    const lower = value.toLowerCase();
    return field.contains ? wanted.some((needle) => lower.includes(needle)) : wanted.includes(lower);
  });
}

/** Whether a row satisfies every field constraint and contains the free text in one of its search strings. */
export function matchesEntityFilter<Row>(model: EntityQueryModel<Row>, filter: EntityFilter, row: Row): boolean {
  if (!model.fields.every((field) => fieldMatches(field, selectedValues(field, filter), row))) return false;
  const needle = filter.text.trim().toLowerCase();
  return !needle || model.search(row).some((value) => value?.toLowerCase().includes(needle));
}

/** The values each field can take: a closed field's declared values, and the values the rows hold for an open one. */
export function fieldDomains<Row>(model: EntityQueryModel<Row>, rows: readonly Row[]): ReadonlyMap<string, readonly string[]> {
  return new Map(model.fields.map((field) => {
    if (field.domain === 'closed') return [field.key, field.values] as const;
    const seen = new Set<string>();
    for (const row of rows) field.value(row).forEach((value) => { if (!/\s/.test(value)) seen.add(value); });
    return [field.key, [...seen]] as const;
  }));
}

export type QueryCompletion = {
  /** The span of the query an option replaces. */
  from: number;
  to: number;
  options: readonly { label: string; insert: string }[];
};

const COMPLETION_LIMIT = 8;

/**
 * Completions for the token at `caret`: field keys while it has no `:`, and then the field's values that start with
 * what follows the token's last `,`. A value completes the token and ends it with a space.
 */
export function completeEntityQuery<Row>(
  model: EntityQueryModel<Row>,
  query: string,
  caret: number,
  domains: ReadonlyMap<string, readonly string[]>,
): QueryCompletion | null {
  const from = query.slice(0, caret).search(/\S*$/);
  const tailLength = query.slice(caret).search(/\s|$/);
  const to = caret + tailLength;
  const token = query.slice(from, to);
  if (!token) return null;
  const colon = token.indexOf(':');
  if (colon < 0) {
    const prefix = token.toLowerCase();
    const options = model.fields.filter((field) => field.key.startsWith(prefix))
      .slice(0, COMPLETION_LIMIT)
      .map((field) => ({ label: `${field.key}:`, insert: `${field.key}:` }));
    return options.length > 0 ? { from, to, options } : null;
  }
  const field = model.fields.find((candidate) => candidate.key === token.slice(0, colon).toLowerCase());
  if (!field) return null;
  const valueStart = from + colon + 1;
  const lastComma = token.lastIndexOf(',');
  const partStart = lastComma > colon ? from + lastComma + 1 : valueStart;
  const partial = query.slice(partStart, to).toLowerCase();
  const chosen = new Set(query.slice(valueStart, partStart).split(',').map((value) => value.toLowerCase()));
  const domain = [...(field.any === undefined ? [] : [field.any]), ...(domains.get(field.key) ?? [])];
  const options = domain
    .filter((value) => value.toLowerCase().startsWith(partial) && !chosen.has(value.toLowerCase()) && value.toLowerCase() !== partial)
    .slice(0, COMPLETION_LIMIT)
    .map((value) => ({ label: value, insert: `${value} ` }));
  return options.length > 0 ? { from: partStart, to, options } : null;
}
