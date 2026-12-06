import type { Shortcut } from '@window-shell/browser/commands';
import { VIEW_TABS, type ViewTab } from '../../src/app-routes';
import { VIEW_TITLES } from './view-titles';

/** Where a command applies: throughout the window, in whichever view is active, or in one view. */
export type CommandScope = 'window' | 'views' | ViewTab;

/**
 * A bindable command as the palette, menus and the keybinding editor name it. `display` gives the title a command shows
 * from what it acts on or its state now; `title` is its name in the keybinding editor and wherever it runs without one.
 */
export type CommandDeclaration = {
  readonly title: string;
  readonly scope: CommandScope;
  readonly shortcut?: Shortcut;
  readonly repeats?: true;
  readonly display?: (arg: never) => string;
};

/** Each view's default Control+digit chord, which follows the view wherever it sits on the rail. */
const VIEW_CHORDS: Partial<Record<ViewTab, string>> = {
  console: '1', graph: '2', requests: '3', issues: '4', notifications: '5', projects: '6', artifacts: '7', settings: '9', logs: '0',
};

export type ViewCommandId = `view.${ViewTab}`;

const viewCommands = Object.fromEntries(VIEW_TABS.map((tab) => {
  const key = VIEW_CHORDS[tab];
  return [`view.${tab}`, {
    title: `Go to ${VIEW_TITLES[tab]}`, scope: 'window', ...key !== undefined && { shortcut: { key, control: true } },
  }];
})) as Record<ViewCommandId, CommandDeclaration>;

const toggle = (shown: string, hidden: string) => (open: boolean) => open ? shown : hidden;
const busy = (idle: string, working: string) => (pending: boolean) => pending ? working : idle;

/** Every command a shortcut can be bound to, by id. Commands of one entity among many are not bindable. */
export const COMMAND_CATALOGUE = {
  commandPalette: { title: 'Command palette', scope: 'window', shortcut: { key: 'K', primary: true } },
  ...viewCommands,
  'history.back': { title: 'Back', scope: 'window', shortcut: { key: '[', primary: true } },
  'history.forward': { title: 'Forward', scope: 'window', shortcut: { key: ']', primary: true } },
  'sidebar.view': {
    title: 'Toggle view sidebar', scope: 'window', shortcut: { key: 'B', primary: true },
    display: toggle('Hide view sidebar', 'Show view sidebar'),
  },
  'sidebar.right': {
    title: 'Toggle right sidebar', scope: 'window', shortcut: { key: 'B', primary: true, alt: true },
    display: ({ open, name }: { open: boolean; name: string }) => `${open ? 'Hide' : 'Show'} ${name}`,
  },
  'theme.system': { title: 'Use system theme', scope: 'window' },
  'theme.light': { title: 'Use light theme', scope: 'window' },
  'theme.dark': { title: 'Use dark theme', scope: 'window' },

  'view.find': {
    title: 'Find', scope: 'views', shortcut: { key: 'F', primary: true }, display: (search: string) => search,
  },
  'sidebar.newCategory': { title: 'New category', scope: 'views' },
  'detail.copyId': { title: 'Copy ID', scope: 'views' },
  'detail.copyLink': { title: 'Copy link', scope: 'views' },
  'detail.pinVersion': { title: 'Pin version', scope: 'views', display: (version: number) => `Pin v${version}` },
  'detail.followLatest': { title: 'Follow latest', scope: 'views' },

  'issue.openConsole': { title: 'Open console', scope: 'issues' },
  'issue.resumeWork': { title: 'Resume work', scope: 'issues' },
  'issue.launchAgent': { title: 'Launch agent…', scope: 'issues' },
  'issue.addComment': { title: 'Add comment', scope: 'issues' },
  'issue.workingNotes': { title: 'Working notes', scope: 'issues' },
  'issue.addToSpace': { title: 'Add to Space', scope: 'issues' },
  'issue.showPins': { title: 'Show pins', scope: 'issues' },
  'issue.hidePins': { title: 'Hide pins', scope: 'issues' },
  'issue.showChildren': { title: 'Show children', scope: 'issues' },
  'issue.approvalEvidence': { title: 'Approval evidence', scope: 'issues' },
  'issue.close.delivered': { title: 'Close as delivered', scope: 'issues' },
  'issue.close.duplicate': { title: 'Close as duplicate', scope: 'issues' },
  'issue.close.wontfix': { title: 'Close as wontfix', scope: 'issues' },
  'issue.reopen': { title: 'Reopen issue', scope: 'issues' },
  'issue.openResolvingRequest': { title: 'Open resolving request', scope: 'issues' },

  'request.showMetadata': { title: 'Show metadata', scope: 'requests' },
  'request.responsibility': { title: 'Responsibility', scope: 'requests' },
  'request.showGitMessage': { title: 'Show Git message', scope: 'requests' },
  'request.toggleSource': { title: 'Toggle source', scope: 'requests', display: toggle('Hide source', 'Show source') },
  'request.editFile': { title: 'Edit', scope: 'requests' },
  'request.discardEdits': { title: 'Discard edits', scope: 'requests' },

  'artifact.openExternally': {
    title: 'Open externally', scope: 'artifacts', display: busy('Open externally', 'Opening…'),
  },
  'artifact.createBriefing': {
    title: 'Create briefing', scope: 'artifacts', display: busy('Create briefing', 'Creating briefing…'),
  },
  'artifact.addToSpace': { title: 'Add to Space', scope: 'artifacts' },
  'artifact.showMetadata': { title: 'Show metadata', scope: 'artifacts' },
  'artifact.toggleJsonView': {
    title: 'Toggle formatted JSON', scope: 'artifacts', display: toggle('Show raw JSON', 'Show formatted JSON'),
  },
  'artifact.edit': { title: 'Edit content', scope: 'artifacts', display: toggle('Resume draft', 'Edit content') },
  'artifact.versionHistory': { title: 'Version history', scope: 'artifacts' },
  'artifact.diffPrevious': {
    title: 'Diff vs previous', scope: 'artifacts', display: toggle('Hide diff', 'Diff vs previous'),
  },

  'chat.parent': { title: 'Go to parent chat', scope: 'console', shortcut: { key: 'Escape' } },
  'chat.showMetadata': { title: 'View metadata', scope: 'console' },
  'chat.toggleArchived': { title: 'Archive or restore', scope: 'console', display: toggle('Restore', 'Archive') },
  'chat.copyMarkdown': {
    title: 'Copy markdown', scope: 'console', display: busy('Copy markdown', 'Copying markdown…'),
  },
  'chat.openMarkdown': {
    title: 'Open markdown', scope: 'console', display: busy('Open markdown', 'Opening markdown…'),
  },
  'chat.toggleStar': { title: 'Star or unstar', scope: 'console', display: toggle('Unstar', 'Star') },
  'chat.showInGraph': { title: 'Show in graph', scope: 'console' },
  'chat.forkedFrom': { title: 'Go to fork origin', scope: 'console', display: (title: string) => `Forked from ${title}` },
  'chat.resumeInMandible': { title: 'Resume in Mandible', scope: 'console' },

  'session.change': { title: 'Change session', scope: 'overview' },

  'task.requestDisable': {
    title: 'Request disable', scope: 'tasks', display: busy('Request disable', 'Recording…'),
  },
  'task.dryRun': { title: 'Dry run', scope: 'tasks' },
  'task.enable': { title: 'Enable task', scope: 'tasks' },

  'graph.openNode': { title: 'Open', scope: 'graph' },

  'timeline.nextEvent': { title: 'Next event', scope: 'timeline', shortcut: { key: 'ArrowRight' }, repeats: true },
  'timeline.previousEvent': {
    title: 'Previous event', scope: 'timeline', shortcut: { key: 'ArrowLeft' }, repeats: true,
  },
  'timeline.nextRow': { title: 'Next row', scope: 'timeline', shortcut: { key: 'ArrowDown' }, repeats: true },
  'timeline.previousRow': { title: 'Previous row', scope: 'timeline', shortcut: { key: 'ArrowUp' }, repeats: true },

  'briefing.rename': { title: 'Rename Briefing', scope: 'briefing' },
  'briefing.exportReviewed': {
    title: 'Export reviewed Markdown', scope: 'briefing', display: busy('Export reviewed Markdown', 'Exporting reviewed Markdown…'),
  },
  'briefing.clear': { title: 'Clear', scope: 'briefing' },
  'briefing.copyResultId': { title: 'Copy result ID', scope: 'briefing', display: busy('Copy result ID', 'Copied result ID') },
  'briefing.toggleSource': { title: 'Toggle source', scope: 'briefing', display: toggle('Hide source', 'Show source') },

  'spaces.arrangeAll': { title: 'Arrange all', scope: 'spaces' },
  'spaces.arrangeSelected': { title: 'Re-layout selected', scope: 'spaces' },
} as const satisfies Record<string, CommandDeclaration>;

export type CatalogueId = keyof typeof COMMAND_CATALOGUE;

/** What a command's `display` takes, or never when its title is fixed. */
export type DisplayArg<Id extends CatalogueId> = (typeof COMMAND_CATALOGUE)[Id] extends { display: (arg: infer A) => string }
  ? A : never;

export const CATALOGUE_IDS = Object.keys(COMMAND_CATALOGUE) as CatalogueId[];

export function isCatalogueId(id: string): id is CatalogueId {
  return Object.hasOwn(COMMAND_CATALOGUE, id);
}
