export const REQUEST_CHANGE_BREAKDOWN_VIEWS = [
  'language',
  'directory',
  'role',
  'flags',
  'largest',
] as const;

export type RequestChangeBreakdownView = typeof REQUEST_CHANGE_BREAKDOWN_VIEWS[number];

export type RequestChangeBreakdownViewState = {
  view: RequestChangeBreakdownView;
  expandedGroups: string[];
  directoryPath: string[];
};

export const DEFAULT_REQUEST_CHANGE_BREAKDOWN_VIEW_STATE: RequestChangeBreakdownViewState = {
  view: 'language',
  expandedGroups: [],
  directoryPath: [],
};

function isBreakdownView(value: unknown): value is RequestChangeBreakdownView {
  return typeof value === 'string'
    && (REQUEST_CHANGE_BREAKDOWN_VIEWS as readonly string[]).includes(value);
}

const LEGACY_FLAG_GROUPS: Readonly<Record<string, string[]>> = {
  'flag:generated': ['flag:generated-only', 'flag:both'],
  'flag:not-generated': ['flag:third-party-only', 'flag:neither'],
  'flag:vendor': ['flag:third-party-only', 'flag:both'],
  'flag:not-vendor': ['flag:generated-only', 'flag:neither'],
};

export function normalizeRequestChangeBreakdownViewState(
  value: unknown,
  defaults: Readonly<RequestChangeBreakdownViewState>,
): RequestChangeBreakdownViewState {
  const record = value && typeof value === 'object'
    ? value as Partial<RequestChangeBreakdownViewState>
    : {};
  const expandedGroups = Array.isArray(record.expandedGroups)
    ? Array.from(new Set(record.expandedGroups.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      ).flatMap(id => LEGACY_FLAG_GROUPS[id] ?? [id])))
    : defaults.expandedGroups;
  const directoryPath = Array.isArray(record.directoryPath)
    ? record.directoryPath.filter(
        (item): item is string => typeof item === 'string' && item.length > 0 && !item.includes('/'),
      )
    : defaults.directoryPath;

  return {
    view: isBreakdownView(record.view) ? record.view : defaults.view,
    expandedGroups,
    directoryPath,
  };
}

export function requestChangeBreakdownStorageKey(requestId: string): string {
  return `mandible:request:change-breakdown:v1:${requestId}`;
}
