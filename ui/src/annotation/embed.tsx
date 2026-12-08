import { onLayerEvent } from './notesShield';
import { createRoot } from 'react-dom/client';
import { INTERFACE_NOTES_EMBED, type EmbedControl } from '../../../src/interface-notes/contract';
import embedStyles from 'mandible-embed-styles';
import { NoticeBox } from '../components/shared/NoticeBox';
import { AgentationHost } from './AgentationHost';
import { connectToBridge } from './embedClient';
import { InterfaceNotesMenu, type InterfaceNotesMenuPorts } from './InterfaceNotesMenu';
import { configureInterfaceNotes, releaseInterfaceNotes, startInterfaceNotes } from './interfaceNotesStore';
import { keepOnTop, useTopLayerContainer } from './topLayer';

/**
 * The interface-notes embed: the module script another app's dev page loads from
 * Mandible's origin. It mounts the Agentation toolbar and the Send menu for the
 * page's app once the bridge names it, and nothing on a page whose origin serves
 * no registered project. Both stay above everything the host page draws (`topLayer.ts`).
 * The host removes and restores them through `window.mandibleInterfaceNotes`
 * (`INTERFACE_NOTES_EMBED.control`).
 */

const HOST_ELEMENT = 'mandible-interface-notes';

function Notice({ children }: { children: string }): JSX.Element {
  return <NoticeBox severity="error" density="compact">{children}</NoticeBox>;
}

function EmbedToolbar({ appName }: { appName: string }): JSX.Element | null {
  return <AgentationHost appName={appName} portalContainer={useTopLayerContainer()} />;
}

/** What one mount added to the page, removed in reverse. */
type Mounted = { cleanups: Array<() => void | Promise<void>> };

let mounted: Mounted | null = null;
let lifecycle: Promise<void> = Promise.resolve();

function queue(step: () => Promise<void>): Promise<void> {
  lifecycle = lifecycle.then(step).catch((error: unknown) => console.error('Mandible interface notes failed to change state.', error));
  return lifecycle;
}

async function mount(): Promise<void> {
  if (mounted || window.top !== window || document.querySelector(HOST_ELEMENT)) return;
  const current: Mounted = { cleanups: [] };
  mounted = current;
  const daemonOrigin = new URL(import.meta.url).origin;
  const connection = await connectToBridge(daemonOrigin);
  if (!connection) {
    mounted = null;
    return;
  }
  if (connection.kind === 'pending') {
    showGrantLink(current, daemonOrigin);
    return;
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
  mountTree(current, root, <><EmbedToolbar appName={identity.project.name} /><InterfaceNotesMenu ports={ports} /></>);
  const stop = startInterfaceNotes();
  current.cleanups.push(() => { stop(); });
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

const control: EmbedControl = { mount: () => queue(mount), unmount: () => queue(unmount) };
(window as unknown as Record<string, EmbedControl>)[INTERFACE_NOTES_EMBED.control] = control;

if (document.body) void control.mount();
else document.addEventListener('DOMContentLoaded', () => void control.mount(), { once: true });
