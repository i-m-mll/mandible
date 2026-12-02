import type { ViewTab } from '../../src/app-routes';

/** Each view's name, as the rail's tips, its commands and the keybinding editor give it. */
export const VIEW_TITLES: Readonly<Record<ViewTab, string>> = {
  overview: 'Session Overview',
  console: 'Chat',
  timeline: 'Timeline',
  requests: 'Requests',
  issues: 'Issues',
  artifacts: 'Artifacts',
  spaces: 'Spaces',
  briefing: 'Briefing',
  notifications: 'Notifications',
  projects: 'Projects',
  graph: 'Graph',
  tasks: 'Tasks',
  settings: 'Settings',
  logs: 'Logs',
};
