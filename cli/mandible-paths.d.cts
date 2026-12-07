export function userHome(): string;
export function expandHome(input: string): string;
export function mandibleHome(): string;
export function mandibleHomePath(...segments: string[]): string;
export function mandibleCacheDir(): string;
export function defaultDbPath(): string;
export function legacyCacheDbPath(): string;
export function liveDbPath(): string;
export function resolveDbPath(explicit?: string): string;
