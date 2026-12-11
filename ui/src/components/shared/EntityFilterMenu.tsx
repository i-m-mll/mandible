import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { getTagVocabulary } from '../../api';

import {
  clearEntityFilter,
  completeEntityQuery,
  constrainedFieldCount,
  entityQueryModel,
  fieldDomains,
  parseEntityFilter,
  parseTimeBound,
  selectedValues,
  toggleFieldValue,
  withAliasesResolved,
  withFieldValues,
  type EntityQueryModel,
  type QueryField,
  type TimeQueryField,
} from '../../query/entity-filter';
import { appTip } from './AppHoverTips';
import { queryClient } from '../../query/client';
import { tagKeys } from '../../query/tags';
import { TAG_FIELD_KEY, type EntityDeclaration } from '../../types/entity-metadata';
import { ChoiceDropdown } from './ChoiceDropdown';
import { SidebarGroupBySection, SidebarSortSection, type SidebarSortState } from './SidebarArrangement';
import type { SidebarGroupBy, SidebarGroupByOption } from './sidebar-arrangement';

/** The most values a field shows as buttons; a field with more offers them through a combobox. */
const BUTTON_LIMIT = 8;

/**
 * A list's query read against its entity declaration: the parsed filter, the values each field can take among
 * `rows`, and completions for the search input. With `onQueryChange`, a Tag filter naming a tag merged into another
 * follows it to that tag.
 */
export function useEntityQuery<Row>(
  declaration: Pick<EntityDeclaration<Row>, 'fields' | 'projects' | 'search'>,
  query: string,
  rows: readonly Row[],
  projectLabel?: (projectId: string) => string,
  onQueryChange?: (query: string) => void,
) {
  const model = useMemo(() => entityQueryModel(declaration, projectLabel), [declaration, projectLabel]);
  const filter = useMemo(() => parseEntityFilter(model, query), [model, query]);
  const followsTags = onQueryChange !== undefined && (filter.values[TAG_FIELD_KEY]?.length ?? 0) > 0;
  const vocabulary = useQuery({
    queryKey: tagKeys.vocabulary, queryFn: ({ signal }) => getTagVocabulary(signal), enabled: followsTags,
  }, queryClient);
  const aliases = vocabulary.data?.aliases;
  useEffect(() => {
    if (!followsTags || !aliases) return;
    const followed = withAliasesResolved(model, query, TAG_FIELD_KEY, new Map(aliases.map(({ alias, tag }) => [alias, tag])));
    if (followed !== query) onQueryChange(followed);
  }, [aliases, followsTags, model, onQueryChange, query]);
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

const BOUND_SIDES = [{ side: '<', label: 'Before' }, { side: '>', label: 'After' }] as const;

/** The bound text a menu input writes for what is typed: a duration without a sign is that long ago. */
function boundText(typed: string): string | null {
  const text = typed.trim().toLowerCase();
  const signed = /^\d+[hdw]$/.test(text) ? `-${text}` : text;
  return parseTimeBound(`<${signed}`) === null ? null : signed;
}

/** What a menu input shows for a bound's text: a past duration without its sign. */
function typedText(bound: string): string {
  return bound.startsWith('-') ? bound.slice(1) : bound;
}

/** One side of a time field's bounds: what is typed stays while it is not yet a bound, and a bound is applied as typed. */
function TimeBoundInput({ label, placeholder, value, onChange }: {
  label: string;
  placeholder: string;
  value: string;
  onChange(value: string): void;
}): JSX.Element {
  const [draft, setDraft] = useState(typedText(value));
  useEffect(() => setDraft((current) => (boundText(current) === value || (current.trim() === '' && value === '') ? current : typedText(value))), [value]);
  const invalid = draft.trim() !== '' && boundText(draft) === null;
  return (
    <input
      className="sidebar-search-filter__field-input sidebar-search-filter__time-input"
      aria-label={label}
      aria-invalid={invalid || undefined}
      placeholder={placeholder}
      value={draft}
      {...appTip('7d, 2w or 12h ago, or 2026-12-01')}
      onChange={(event) => {
        const next = event.currentTarget.value;
        setDraft(next);
        const bound = boundText(next);
        if (next.trim() === '') onChange('');
        else if (bound !== null) onChange(bound);
      }}
    />
  );
}

/** A timestamp field's bounds: before and after an instant, each a signed duration from now or a day. */
function TimeFieldSection<Row>({ field, current, set }: {
  field: TimeQueryField<Row>;
  current: readonly string[];
  set(values: readonly string[]): void;
}): JSX.Element {
  const bound = (side: string) => [...current].reverse().find((value) => value.startsWith(side))?.slice(1) ?? '';
  return (
    <div className="sidebar-search-filter__section">
      <span className="sidebar-search-filter__label">{field.label}</span>
      <div className="sidebar-search-filter__options" role="group" aria-label={field.label}>
        {BOUND_SIDES.map(({ side, label }) => (
          <TimeBoundInput
            key={side}
            label={`${field.label} ${label.toLocaleLowerCase()}`}
            placeholder={label}
            value={bound(side)}
            onChange={(value) => set(BOUND_SIDES.flatMap((entry) => {
              const text = entry.side === side ? value : bound(entry.side);
              return text ? [`${entry.side}${text}`] : [];
            }))}
          />
        ))}
      </div>
    </div>
  );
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
  if (field.domain === 'time') return <TimeFieldSection field={field} current={current} set={set} />;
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
      <div className="sidebar-search-filter__options" role="group" aria-label={field.label}>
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
