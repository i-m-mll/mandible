import { useCallback, useState } from 'react';

interface TextDraft {
  text: string;
  base: string;
}

/**
 * Text a field shows while its value is a normalized form of what was typed.
 * A draft records the value it stands for; once the value differs from that
 * base, the value wins, so refreshes and external edits replace the draft.
 */
export function useTextDraft(value: string): [string, (text: string, base: string) => void] {
  const [draft, setDraft] = useState<TextDraft | null>(null);
  const hold = useCallback((text: string, base: string) => setDraft({ text, base }), []);
  return [draft !== null && draft.base === value ? draft.text : value, hold];
}
