export type ProcessMatch = 'same' | 'other' | 'unknown';
export function parseProcessStart(text: string): string | null;
export function processStartEnvironment(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function parseProcessRows(output: string): Map<number, { startedAt: string; rest: string }>;
export function recordedProcessStart(record: object | null | undefined): unknown;
export function compareProcessStart(recorded: unknown, observed: string): ProcessMatch;
export function compareProcessRecords(left: { pid?: number | null } | null | undefined, right: { pid?: number | null } | null | undefined): ProcessMatch;
