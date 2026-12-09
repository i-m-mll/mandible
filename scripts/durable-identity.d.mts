export interface DurableIdentity { readonly dev?: number; readonly ino: number }
export function durableIdentity(stat: { dev: number; ino: number }): DurableIdentity;
export function isDurableIdentity(value: unknown): value is DurableIdentity;
export function sameDurableIdentity(recorded: unknown, live: { ino: number } | null | undefined): boolean;
