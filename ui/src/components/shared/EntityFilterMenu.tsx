import { useMemo, type ReactNode } from 'react';

import {
  clearEntityFilter,
  completeEntityQuery,
  constrainedFieldCount,
  entityQueryModel,
  fieldDomains,
  parseEntityFilter,
  selectedValues,
  toggleFieldValue,
  withFieldValues,
  type EntityQueryModel,
  type QueryField,
} from '../../query/entity-filter';
import type { EntityDeclaration } from '../../types/entity-metadata';
import { ChoiceDropdown } from './ChoiceDropdown';
import { SidebarGroupBySection, SidebarSortSection, type SidebarSortState } from './SidebarArrangement';
import type { SidebarGroupBy, SidebarGroupByOption } from './sidebar-arrangement';

/** The most values a field shows as buttons; a field with more offers them through a combobox. */
const BUTTON_LIMIT = 12;

/**
 * A list's query read against its entity declaration: the parsed filter, the values each field can take among
 * `rows`, and completions for the search input.
 */
export function useEntityQuery<Row>(
  declaration: Pick<EntityDeclaration<Row>, 'fields' | 'projects' | 'search'>,
  query: string,
  rows: readonly Row[],
  projectLabel?: (projectId: string) => string,
) {
  const model = useMemo(() => entityQueryModel(declaration, projectLabel), [declaration, projectLabel]);
  const filter = useMemo(() => parseEntityFilter(model, query), [model, query]);
  const domains = useMemo(() => fieldDomains(model, rows), [model, rows]);
  return {
    model,
    filter,
    domains,
    constrained: constrainedFieldCount(model, filter),
    complete: (value: string, caret: number) => completeEntityQuery(model, value, caret, domains),
  };
}

export type EntityQueryState<Row> = ReturnType<typeof useEntityQuery<Row>>;

function optionClass(active: boolean): string {
  return `sidebar-search-filter__option${active ? ' sidebar-search-filter__option--active' : ''}`;
}

function FieldSection<Row>({ model, field, query, onChange, domain }: {
  model: EntityQueryModel<Row>;
  field: QueryField<Row>;
  query: string;
  onChange(query: string): void;
  domain: readonly string[];
}): JSX.Element | null {
  const filter = parseEntityFilter(model, query);
  const current = selectedValues(field, filter);
  const set = (values: readonly string[]) => onChange(withFieldValues(model, query, field.key, values));
  let body: ReactNode;
  if (field.contains) {
    body = (
      <input
        className="sidebar-search-filter__field-input"
        aria-label={field.label}
        value={current.join(',')}
        onChange={(event) => set(event.currentTarget.value.split(/[\s,]+/).filter(Boolean))}
      />
    );
  } else if (field.select === 'one' && field.domain === 'closed') {
    const unconstrained = field.any !== undefined || field.default === undefined;
    body = (
      <div className="sidebar-search-filter__options sidebar-search-filter__options--segmented" role="group" aria-label={field.label}>
        {unconstrained ? (
          <button
            type="button"
            aria-pressed={current.length === 0 || current[0] === field.any}
            className={optionClass(current.length === 0 || current[0] === field.any)}
            onClick={() => set(field.any === undefined ? [] : [field.any])}
          >
            All
          </button>
        ) : null}
        {field.values.map((value) => (
          <button key={value} type="button" aria-pressed={current[0] === value} className={optionClass(current[0] === value)} onClick={() => set([value])}>
            {field.valueLabels[value] ?? value}
          </button>
        ))}
      </div>
    );
  } else {
    const values = field.domain === 'closed' ? field.values : [...new Set([...current, ...domain])];
    if (values.length === 0) return null;
    const pick = (value: string) => onChange(field.select === 'one'
      ? withFieldValues(model, query, field.key, current.includes(value) ? [] : [value])
      : toggleFieldValue(model, query, field.key, value));
    body = values.length > BUTTON_LIMIT ? (
      <ChoiceDropdown
        filter
        label={field.label}
        prompt={`Filter ${field.label.toLocaleLowerCase()}`}
        value={field.select === 'one' ? current[0] ?? '' : current}
        choices={values.map((value) => ({ value, label: field.valueLabels[value] ?? value }))}
        onChange={pick}
      />
    ) : (
      <div className="sidebar-search-filter__options" role="group" aria-label={field.label}>
        {values.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={current.includes(value)}
            className={optionClass(current.includes(value))}
            onClick={() => pick(value)}
          >
            {field.valueLabels[value] ?? value}
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="sidebar-search-filter__section">
      <span className="sidebar-search-filter__label">{field.label}</span>
      {body}
    </div>
  );
}

/**
 * A view's one filter menu: a section per field of its query, the view's own options, Group by, and Sort. Clear
 * puts every field and the sort back to their defaults and keeps the search text.
 */
export function EntityFilterMenu<Row>({ state, query, onQueryChange, groupBy, sort, onClear, children }: {
  state: EntityQueryState<Row>;
  query: string;
  onQueryChange(query: string): void;
  groupBy?: { options: readonly SidebarGroupByOption[]; value: SidebarGroupBy; onChange(value: SidebarGroupBy): void };
  sort?: SidebarSortState;
  /** Resets the view's own options along with the query and sort. */
  onClear?(): void;
  /** Options of the view's own that are not fields of the entity. */
  children?: ReactNode;
}): JSX.Element {
  return (
    <>
      <div className="sidebar-search-filter__section sidebar-search-filter__section--header">
        <span>Filters</span>
        <button
          type="button"
          className="sidebar-search-filter__clear-action"
          onClick={() => {
            onQueryChange(clearEntityFilter(state.model, query));
            sort?.reset();
            onClear?.();
          }}
        >
          Clear
        </button>
      </div>
      {state.model.fields.map((field) => (
        <FieldSection
          key={field.key}
          model={state.model}
          field={field}
          query={query}
          onChange={onQueryChange}
          domain={state.domains.get(field.key) ?? []}
        />
      ))}
      {children}
      {groupBy && groupBy.options.length > 1 ? <SidebarGroupBySection options={groupBy.options} value={groupBy.value} onChange={groupBy.onChange} /> : null}
      {sort ? <SidebarSortSection sort={sort} /> : null}
    </>
  );
}

/** The count a view's filter trigger shows: the fields away from their defaults, and a sort that is not the default. */
export function entityFilterCount<Row>(state: EntityQueryState<Row>, sort?: SidebarSortState): number {
  return state.constrained + Number(sort ? !sort.isDefault : false);
}
