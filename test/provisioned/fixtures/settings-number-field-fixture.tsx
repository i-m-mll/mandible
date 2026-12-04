import { render } from './host-render';
import { SettingsView } from '../../../ui/src/views/settings';
import { DEFAULT_CHILD_RETENTION_SETTINGS } from '../../../src/conversations/retention-contract';
import { INTERFACE_NOTES_EMBED } from '../../../src/interface-notes/contract';

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
window.fetch = async (input) => {
  const path = String(input);
  if (path === '/api/client-auth/whoami') return json({ authenticated: true, session: { csrf_token: 'fixture' } });
  if (path === '/api/settings/child-retention') return json(DEFAULT_CHILD_RETENTION_SETTINGS);
  if (path === '/api/user-settings/managed_chat_defaults') return json({ value: null });
  if (path === INTERFACE_NOTES_EMBED.grants) return json({ grants: [] });
  throw new Error('Unmodeled Settings fixture request: ' + path);
};

const host = document.getElementById('root')!;
let settings: Record<string, string> = { log_retention_days: '30' };
const saves: string[] = [];
const onSave = async (key: string, value: string) => {
  saves.push(`${key}=${value}`);
  await new Promise(resolve => setTimeout(resolve, 50));
  settings = { ...settings, [key]: value };
  refresh();
};
const refresh = () => render(<SettingsView settings={settings} onSave={onSave} instance={null} />, host);
refresh();
Object.assign(window, { settingsSaves: saves });
