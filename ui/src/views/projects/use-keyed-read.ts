import { useEffect, useRef, useState } from 'react';

/** A read's outcome for the request it was made for; a newer request's read replaces it. */
type Read<T> = { key: string; value: T } | { key: string; error: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/**
 * Reads `load` for `key`, again whenever `generation` advances. While a read is in flight the last settled outcome
 * stays shown, marked stale when it was for another key; a null key shows nothing.
 */
export function useKeyedRead<T>(
  key: string | null,
  generation: number,
  load: (signal: AbortSignal) => Promise<T>,
): (Read<T> & { stale: boolean }) | null {
  const [read, setRead] = useState<Read<T> | null>(null);
  const latestLoad = useRef(load);
  latestLoad.current = load;
  useEffect(() => {
    if (key === null) return undefined;
    const controller = new AbortController();
    latestLoad.current(controller.signal).then(
      (value) => setRead({ key, value }),
      (error: unknown) => { if (!isAbort(error)) setRead({ key, error: errorText(error) }); },
    );
    return () => controller.abort();
  }, [key, generation]);
  return key === null || read === null ? null : { ...read, stale: read.key !== key };
}
