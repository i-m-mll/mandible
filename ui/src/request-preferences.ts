export const REQUEST_AUTO_SHOW_CONSOLE_SETTING = 'request.auto_show_console_on_approval';
export const REQUEST_AUTO_RETURN_TO_OVERVIEW_SETTING = 'request.auto_return_to_overview_on_success';
export const REQUEST_RETAIN_FINALIZED_SELECTION_SETTING = 'request.retain_finalized_selection';

export function enabledSetting(settings: Record<string, string>, key: string, defaultEnabled = true): boolean {
  return settings[key] == null ? defaultEnabled : settings[key] === 'true';
}
