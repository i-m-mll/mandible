import type { EntityDeclaration, EnumField } from '../../types/entity-metadata';
import {
  filterFields,
  parseEntityFilter,
  toggleFieldValue,
  withFieldValues,
} from '../../query/entity-filter';

type EntityFilterSectionsProps<Row> = {
  declaration: EntityDeclaration<Row>;
  query: string;
  onChange: (query: string) => void;
};

function optionClass(active: boolean): string {
  return `sidebar-search-filter__option${active ? ' sidebar-search-filter__option--active' : ''}`;
}

/** One filter-menu section per filterable field of an entity declaration, editing the list's search query. */
export function EntityFilterSections<Row>({ declaration, query, onChange }: EntityFilterSectionsProps<Row>) {
  const selected = parseEntityFilter(declaration, query).values;
  const section = (field: EnumField<Row>) => {
    const current = selected[field.key] ?? [];
    if (field.select === 'many') {
      return (
        <div className="sidebar-search-filter__options">
          {field.values.map((value) => (
            <button
              key={value}
              type="button"
              className={optionClass(current.includes(value))}
              onClick={() => onChange(toggleFieldValue(declaration, query, field.key, value))}
            >
              {value}
            </button>
          ))}
        </div>
      );
    }
    const allActive = field.any === undefined ? current.length === 0 : current[0] === field.any;
    return (
      <div className="sidebar-search-filter__options sidebar-search-filter__options--segmented">
        <button
          type="button"
          className={optionClass(allActive)}
          onClick={() => onChange(withFieldValues(declaration, query, field.key, field.any === undefined ? [] : [field.any]))}
        >
          {field.any ?? 'all'}
        </button>
        {field.values.map((value) => (
          <button
            key={value}
            type="button"
            className={optionClass(current[0] === value)}
            onClick={() => onChange(withFieldValues(declaration, query, field.key, [value]))}
          >
            {value}
          </button>
        ))}
      </div>
    );
  };
  return (
    <>
      {filterFields(declaration).map((field) => (
        <div key={field.key} className="sidebar-search-filter__section">
          <span className="sidebar-search-filter__label">{field.label}</span>
          {section(field)}
        </div>
      ))}
    </>
  );
}
