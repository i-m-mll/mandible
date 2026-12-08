import { useEffect, useState } from 'react';

/**
 * Keeps the notes layers above everything the page draws, on Mandible's own page and
 * in the embed. Each layer (Agentation's portal, the embed's shadow host) is a manual
 * popover, so it is in the top layer, above any z-index. A modal dialog makes everything outside itself inert,
 * so while the host has one open the layers live inside the newest one. A host
 * layer that enters the top layer after ours (a popover, a fullscreen element) is
 * answered by showing ours again, which puts them last; the notes interface's own
 * popovers (`data-feedback-toolbar`) neither trigger that nor go beneath it. Events in the layers are
 * kept from the host by `notesShield.ts`.
 */

const PORTAL = '[data-agentation-portal]';
const LAYER_STYLE = 'position:fixed;inset:0 auto auto 0;margin:0;padding:0;border:0;background:transparent;'
  + 'width:0;height:0;overflow:visible';

/** The host's open modal dialogs, oldest first. */
let modals: HTMLDialogElement[] = [];
const listeners = new Set<() => void>();

function container(): HTMLElement {
  return modals.at(-1) ?? document.body;
}

function trackModals(): void {
  const open = [...document.querySelectorAll<HTMLDialogElement>('dialog:modal')];
  const next = [...modals.filter((dialog) => open.includes(dialog)), ...open.filter((dialog) => !modals.includes(dialog))];
  if (next.length === modals.length && next.every((dialog, index) => dialog === modals[index])) return;
  modals = next;
  listeners.forEach((listener) => listener());
}

function deepActiveElement(): HTMLElement | null {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return focused instanceof HTMLElement ? focused : null;
}

/**
 * Shows `layer`, and the popovers open in its shadow root, last in the top layer,
 * inside `into` when given. Moving a popover closes it, and so does hiding it to
 * show it again; the focus it held is restored.
 */
function raise(layer: HTMLElement, into?: HTMLElement): void {
  const nested = [...(layer.shadowRoot?.querySelectorAll<HTMLElement>(':popover-open') ?? [])];
  const focused = deepActiveElement();
  const restore = focused && layer.contains(document.activeElement) ? focused : null;
  if (into && layer.parentNode !== into) into.appendChild(layer);
  for (const open of [layer, ...nested]) {
    if (open.matches(':popover-open')) open.hidePopover();
    open.showPopover();
  }
  restore?.focus({ preventScroll: true });
}

/** Layers raised after Agentation's portal, in order: the embed's shadow host. */
const layers: HTMLElement[] = [];

/** The notes interface's own popovers in the page's DOM, such as Mandible's Send menu, which stay above the layers. */
function notesPopovers(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(`[data-feedback-toolbar]:popover-open:not(${PORTAL}, ${PORTAL} *)`)]
    .filter((popover) => !layers.includes(popover));
}

/** Raises everything that sits after the portal; the portal's own toggle calls this once it is raised. */
function raiseAfterPortal(): void {
  for (const layer of layers) raise(layer);
  for (const popover of notesPopovers()) raise(popover);
}

function raiseAll(): void {
  const portal = document.querySelector<HTMLElement>(PORTAL);
  if (portal?.matches(':popover-open')) raise(portal);
  else raiseAfterPortal();
}

function onToggle(event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLElement) || (event as ToggleEvent).newState !== 'open') return;
  if (target.matches(PORTAL)) raiseAfterPortal();
  else if (!layers.includes(target) && !target.matches('[data-feedback-toolbar]')) raiseAll();
}

let holders = 0;
let stopTracking: (() => void) | null = null;

/**
 * Keeps the notes layers on top while held: follows the page's modal dialogs and answers every later top-layer entry
 * that is not part of the notes interface by raising them again. Returns the release.
 */
function holdTopLayer(): () => void {
  holders += 1;
  if (holders === 1) {
    trackModals();
    const observer = new MutationObserver(trackModals);
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    document.addEventListener('toggle', onToggle, true);
    document.addEventListener('fullscreenchange', raiseAll);
    stopTracking = () => {
      observer.disconnect();
      document.removeEventListener('toggle', onToggle, true);
      document.removeEventListener('fullscreenchange', raiseAll);
      modals = [];
    };
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    holders -= 1;
    if (holders === 0) {
      stopTracking?.();
      stopTracking = null;
    }
  };
}

/** Mounts the embed's shadow host in the top layer after Agentation's portal and keeps it there; returns the function that stops. */
export function keepOnTop(host: HTMLElement): () => void {
  host.setAttribute('popover', 'manual');
  host.style.cssText = LAYER_STYLE;
  layers.push(host);
  const place = () => raise(host, container());
  listeners.add(place);
  const release = holdTopLayer();
  place();
  return () => {
    listeners.delete(place);
    layers.splice(layers.indexOf(host), 1);
    release();
  };
}

/** Keeps the notes layers on top while the calling component is mounted. */
export function useNotesTopLayer(): void {
  useEffect(holdTopLayer, []);
}

/** Where Agentation mounts: the host's newest modal dialog, or the body. */
export function useTopLayerContainer(): HTMLElement {
  const [current, setCurrent] = useState(container);
  useEffect(() => {
    const listener = () => setCurrent(container());
    listeners.add(listener);
    listener();
    return () => { listeners.delete(listener); };
  }, []);
  return current;
}
