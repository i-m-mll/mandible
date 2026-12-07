import { createContext } from 'react';

/** The comment threads a comment surface shows, and which of them is active (selected or hovered). */
export type CommentHighlights = { threads: ReadonlySet<string>; active: ReadonlySet<string> };

/** Provided by a comment surface to the documents inside it, which draw its threads' highlights as controls. */
export const CommentHighlightsContext = createContext<CommentHighlights | null>(null);
