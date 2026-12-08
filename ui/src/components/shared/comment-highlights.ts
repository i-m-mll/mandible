import { createContext } from 'react';

/** The comment threads a comment surface shows, and which of them is active (selected or hovered). */
export type CommentHighlights = { threads: ReadonlySet<string>; active: ReadonlySet<string> };

/** Provided by a comment surface to the documents inside it, which draw its threads' highlights as controls. */
export const CommentHighlightsContext = createContext<CommentHighlights | null>(null);

/** The attributes that make a thread's first highlighted fragment (or diff line) its keyboard control. */
export const commentHighlightControl = { tabindex: '0', role: 'button', 'aria-label': 'Open comment' } as const;

/** A thread's keyboard control inside `root`, including inside open shadow roots such as a diff renderer's. */
export function findCommentHighlightControl(root: ParentNode, id: string): HTMLElement | null {
  const selector = `[data-markdown-range-id="${CSS.escape(id)}"][tabindex]`;
  const found = root.querySelector<HTMLElement>(selector);
  if (found) return found;
  for (const host of root.querySelectorAll('*')) {
    const inner = host.shadowRoot && findCommentHighlightControl(host.shadowRoot, id);
    if (inner) return inner;
  }
  return null;
}
