import { onLayerEvent } from './notesShield';
import { createRoot } from 'react-dom/client';
import { INTERFACE_NOTES_EMBED, type EmbedControl, type EmbedMountOutcome } from '../../../src/interface-notes/contract';
import embedStyles from 'mandible-embed-styles';
import { NoticeBox } from '../components/shared/NoticeBox';
import { AgentationHost } from './AgentationHost';
import { connectToBridge } from './embedClient';
import { InterfaceNotesMenu, type InterfaceNotesMenuPorts } from './InterfaceNotesMenu';
import { configureInterfaceNotes, releaseInterfaceNotes, startInterfaceNotes } from './interfaceNotesStore';
import { keepOnTop } from './topLayer';

/**
 * The interface-notes embed: the module script another app's dev page loads from
 * Mandible's origin. It mounts the Agentation toolbar and the Send menu for the
 * page's app once the bridge names it, and nothing on a page whose origin serves
 * no registered project. Both stay above everything the host page draws (`topLayer.ts`).
 * The host removes and restores them through `window.mandibleInterfaceNotes`
 * (`INTERFACE_NOTES_EMBED.control`), whose `mount()` resolves to what it showed.
 */

const HOST_ELEMENT = 'mandible-interface-notes';

function Notice({ children }: { children: string }): JSX.Element {
  return <NoticeBox severity="error" density="compact">{children}</NoticeBox>;
}

/** What one mount added to the page, removed in reverse, and what it showed. */
type Mounted = { cleanups: Array<() => void | Promise<void>>; outcome: EmbedMountOutcome };

let mounted: Mounted | null = null;
let lifecycle: Promise<unknown> = Promise.resolve();

/** Runs the step after every earlier one; a step that throws rejects its own call and leaves later steps running. */
function queue<T>(step: () => Promise<T>): Promise<T> {
  const result = lifecycle.then(step);
  lifecycle = result.catch((error: unknown) => console.error('Mandible interface notes failed to change state.', error));
  return result;
}

async function mount(): Promise<EmbedMountOutcome> {
  if (mounted) return mounted.outcome;
  if (window.top !== window) return { kind: 'refused', code: 'not_top_level' };
  if (document.querySelector(HOST_ELEMENT)) return { kind: 'mounted' };
  const daemonOrigin = new URL(import.meta.url).origin;
  const connection = await connectToBridge(daemonOrigin);
  if (connection.kind === 'unreachable') return connection;
  if (connection.kind === 'refused') {
    console.error(`Mandible refused interface notes for ${window.location.origin}: ${connection.code}`);
    return connection;
  }
  const current: Mounted = { cleanups: [], outcome: { kind: connection.kind === 'pending' ? 'pending' : 'mounted' } };
  mounted = current;
  if (connection.kind === 'pending') {
    showGrantLink(current, daemonOrigin);
    return current.outcome;
  }
  const { identity, transport } = connection;
  // Closing the bridge settles the store's queued writes, which then stay persisted for the next mount.
  current.cleanups.push(releaseInterfaceNotes, connection.close);
  configureInterfaceNotes({
    app: identity.app,
    origin: window.location.origin,
    transport,
    revision: () => null,
    migrateLegacyCache: false,
    storageScope: `:${identity.app}`,
  });

  const root = createHost(current);
  const ports: InterfaceNotesMenuPorts = { transport, Notice, layerEvents: onLayerEvent };
  mountTree(current, root, <><AgentationHost appName={identity.project.name} /><InterfaceNotesMenu ports={ports} /></>);
  const stop = startInterfaceNotes();
  current.cleanups.push(() => { stop(); });
  return current.outcome;
}

async function unmount(): Promise<void> {
  const current = mounted;
  mounted = null;
  // In reverse: the store stops listening, the toolbar leaves the page, the bridge closes, the store is released.
  for (const cleanup of current?.cleanups.reverse() ?? []) await cleanup();
}

/**
 * On an origin the operator has not allowed, one small link to Mandible's grant view,
 * opened as its own top-level page; nothing is granted from this page.
 */
function showGrantLink(current: Mounted, daemonOrigin: string): void {
  const root = createHost(current);
  const url = new URL(INTERFACE_NOTES_EMBED.grantView, daemonOrigin);
  url.searchParams.set('section', 'settings-issues');
  url.searchParams.set('embed_origin', window.location.origin);
  mountTree(current, root,
    <a className="interface-notes-grant-link" href={url.href} target="_blank" rel="noopener noreferrer"
      title="This page asked to show Mandible's interface-notes toolbar. Allow it in Mandible's Settings.">
      Allow Mandible notes
    </a>);
}

function mountTree(current: Mounted, host: ShadowRoot, tree: JSX.Element): void {
  const root = createRoot(host);
  root.render(tree);
  current.cleanups.push(() => root.unmount());
}

function createHost(current: Mounted): ShadowRoot {
  const host = document.createElement(HOST_ELEMENT);
  // Everything in this shadow root (the Send menu, the grant link) is the toolbar's own interface. Agentation tests
  // some events and hit points against the element it sees, which outside the shadow root is this host, so the
  // marker is on the host as well as on the menu.
  host.setAttribute('data-feedback-toolbar', '');
  // Agentation names React components only on a page where it finds a React fiber on
  // the body, the root or one of the body's children (`isReactPage`). This embed's root
  // is inside the host's shadow root, and a React 18 or later createRoot app has only
  // `__reactContainer$` on its root, so neither marks the page. This key is what it looks for.
  (host as unknown as Record<string, unknown>)['__reactProps$mandibleInterfaceNotes'] = {};
  const light = window.matchMedia('(prefers-color-scheme: light)');
  const theme = () => host.setAttribute('data-theme', light.matches ? 'light' : 'dark');
  theme();
  light.addEventListener('change', theme);
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = embedStyles;
  root.appendChild(style);
  const stopKeepingOnTop = keepOnTop(host);
  current.cleanups.push(() => {
    light.removeEventListener('change', theme);
    stopKeepingOnTop();
    host.remove();
  });
  return root;
}

const mountOnLoad = () => queue(mount);
const loaded = document.body
  ? mountOnLoad()
  : new Promise<EmbedMountOutcome>((resolve, reject) =>
    document.addEventListener('DOMContentLoaded', () => mountOnLoad().then(resolve, reject), { once: true }));
// The queue has logged a mount that threw; a host that awaits `loaded` still sees the rejection.
loaded.catch(() => undefined);

const control: EmbedControl = { mount: () => queue(mount), unmount: () => queue(unmount), loaded };
(window as unknown as Record<string, EmbedControl>)[INTERFACE_NOTES_EMBED.control] = control;
