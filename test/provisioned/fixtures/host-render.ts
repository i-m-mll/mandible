import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

const roots = new WeakMap<Element | DocumentFragment, Root>();

/** Renders into a host synchronously, reusing its root; `null` unmounts it. Fixtures re-render one host many times. */
export function render(tree: ReactNode, host: Element | DocumentFragment): void {
  let root = roots.get(host);
  if (tree === null) {
    root?.unmount();
    roots.delete(host);
    return;
  }
  if (!root) roots.set(host, root = createRoot(host));
  flushSync(() => root.render(tree));
}
