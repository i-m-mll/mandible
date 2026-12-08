/**
 * The shield for the notes layers: the shadow hosts of Agentation's toolbar and of the embed. An event that belongs
 * to a notes layer is delivered inside that layer and nowhere else, so using the notes toolbar is never seen by the
 * page as a press outside, a loss of focus or a key press, and the page's open menus and dialogs stay open.
 *
 * A window capture listener per shielded type stops such an event before any page listener runs, then dispatches a
 * non-composed copy on its innermost target, which runs the layer's own handlers and stops at its shadow root. A
 * click is cancelled and its copy dispatched in the next task, where it alone performs the activation. Focus moving
 * from a page element into a layer is hidden from the page until focus lands on another page element, when the page
 * sees the element it left lose focus to the one it reaches. Focus that leaves a layer for nothing (a press on an
 * unfocusable page element to annotate it, the layer hiding its focused element, the window losing focus) releases
 * nothing, so annotating an open combobox's option does not blur its input.
 *
 * Installed on evaluation: the module must be the first import of an entry, so its listeners precede the page's.
 */

const LAYERS = 'agentation-toolbar, mandible-interface-notes';
/** The embed's own host, where every key belongs to the layer; in Agentation's only keys typed into a field do. */
const EMBED_LAYER = 'mandible-interface-notes';

const POINTER_TYPES = ['pointerdown', 'mousedown', 'click'] as const;
const KEY_TYPES = ['keydown', 'keyup', 'keypress'] as const;
const FOCUS_TYPES = ['focus', 'focusin', 'blur', 'focusout'] as const;

export type LayerEventListener = (event: Event) => void;
/** Subscribes to the shielded events of the notes layers, each called with the original before its copy is delivered. */
export type LayerEvents = (listener: LayerEventListener) => () => void;

const subscribers = new Set<LayerEventListener>();
/** Events the shield dispatched itself, which pass it untouched. */
const own = new WeakSet<Event>();
/** The page element focus left for a layer, whose loss of focus the page has not yet seen. */
let withheld: Element | null = null;
/** The page element focus is arriving at from a layer, and the page element the page last saw focused. */
let arriving: { element: Element; from: Element | null } | null = null;

/** The notes layer `node` is in, crossing shadow roots, or null. */
function layerOf(node: EventTarget | null): Element | null {
  let current: Node | null = node instanceof Node ? node : null;
  while (current) {
    if (current instanceof Element && current.matches(LAYERS)) return current;
    current = current instanceof ShadowRoot ? current.host : current.parentNode;
  }
  return null;
}

export function inNotesLayer(node: EventTarget | null): boolean {
  return layerOf(node) !== null;
}

export const onLayerEvent: LayerEvents = (listener) => {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
};

function typedIntoField(origin: EventTarget | undefined): boolean {
  return origin instanceof HTMLElement && (origin.matches('input, textarea, select') || origin.isContentEditable);
}

/** A copy of `event` with every field it carries, overridden by `init`. */
function copyOf(event: Event, init: EventInit & { relatedTarget?: EventTarget | null }): Event {
  const fields: Record<string, unknown> = {};
  for (const key in event) fields[key] = (event as unknown as Record<string, unknown>)[key];
  const Copy = event.constructor as new (type: string, init: EventInit) => Event;
  return new Copy(event.type, { ...fields, ...init });
}

function dispatch(target: EventTarget, event: Event): Event {
  own.add(event);
  target.dispatchEvent(event);
  return event;
}

/** Runs the layer's handlers for `event` on `origin`; the copy stops at the layer's shadow root. */
function deliver(event: Event, origin: EventTarget | undefined): void {
  if (!(origin instanceof Node) || !(origin.getRootNode() instanceof ShadowRoot)) return;
  if (dispatch(origin, copyOf(event, { composed: false })).defaultPrevented) event.preventDefault();
}

function stop(event: Event): void {
  event.stopImmediatePropagation();
  subscribers.forEach((listener) => listener(event));
}

function shieldPointer(event: Event): void {
  const origin = event.composedPath()[0];
  if (!layerOf(origin ?? null)) return;
  stop(event);
  if (event.type !== 'click') {
    deliver(event, origin);
    return;
  }
  // A dispatched click performs its activation, so only the copy may; it runs once the original is done.
  event.preventDefault();
  if (!(origin instanceof Node) || !(origin.getRootNode() instanceof ShadowRoot)) return;
  const copy = copyOf(event, { composed: false });
  setTimeout(() => dispatch(origin, copy));
}

function shieldKey(event: Event): void {
  const origin = event.composedPath()[0];
  const layer = layerOf(origin ?? null);
  if (!layer || (!layer.matches(EMBED_LAYER) && !typedIntoField(origin))) return;
  stop(event);
  deliver(event, origin);
}

/** The page sees `left` lose focus to `to`, as it would have when focus first left it for a layer, if it is still on the page. */
function releaseWithheld(to: Element): Element | null {
  const left = withheld;
  withheld = null;
  if (!left?.isConnected) return null;
  dispatch(left, new FocusEvent('blur', { composed: true, relatedTarget: to, view: window }));
  dispatch(left, new FocusEvent('focusout', { bubbles: true, composed: true, relatedTarget: to, view: window }));
  return left;
}

function shieldFocus(event: Event): void {
  const origin = event.composedPath()[0];
  const related = (event as FocusEvent).relatedTarget;
  if (layerOf(origin ?? null)) {
    stop(event);
    deliver(event, origin);
    return;
  }
  if (!(origin instanceof Element)) return;
  if (event.type === 'blur' || event.type === 'focusout') {
    if (!layerOf(related)) return;
    event.stopImmediatePropagation();
    withheld = origin;
    return;
  }
  if (withheld === origin) {
    event.stopImmediatePropagation();
    if (event.type === 'focusin') withheld = null;
    return;
  }
  if (arriving?.element !== origin) {
    if (!withheld && !layerOf(related)) return;
    arriving = { element: origin, from: releaseWithheld(origin) };
  }
  event.stopImmediatePropagation();
  const from = arriving.from;
  if (event.type === 'focusin') arriving = null;
  dispatch(origin, copyOf(event, { composed: true, relatedTarget: from }));
}

function install(): void {
  const listen = (types: readonly string[], shield: (event: Event) => void) => {
    for (const type of types) window.addEventListener(type, (event) => { if (!own.has(event)) shield(event); }, true);
  };
  listen(POINTER_TYPES, shieldPointer);
  listen(KEY_TYPES, shieldKey);
  listen(FOCUS_TYPES, shieldFocus);
}

install();
