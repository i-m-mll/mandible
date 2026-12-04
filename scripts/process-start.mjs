const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/;

/** An English `lstart`, with the day before or after the month, as the ISO time it is in UTC. Null for any other text. */
export function parseProcessStart(text) {
  const match = /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) +(?:([A-Z][a-z]{2}) +(\d{1,2})|(\d{1,2}) +([A-Z][a-z]{2})) +(\d{2}:\d{2}:\d{2}) +(\d{4})$/.exec(text);
  if (!match) return null;
  const month = MONTHS.indexOf(match[1] ?? match[4]) + 1;
  const iso = `${match[6]}-${String(month).padStart(2, '0')}-${(match[2] ?? match[3]).padStart(2, '0')}T${match[5]}.000Z`;
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString() === iso ? iso : null;
}

/**
 * The environment in which `ps` prints `lstart` the same for every caller:
 * English, in UTC. LC_ALL would override the others, and a C LC_CTYPE escapes
 * non-ASCII paths.
 */
export function processStartEnvironment(env = process.env) {
  const { LC_ALL: _all, LANG: _lang, ...inherited } = env;
  return { ...inherited, LC_TIME: 'C', LC_CTYPE: 'UTF-8', TZ: 'UTC' };
}

/** `ps -o pid=,lstart=[,…]` rows printed under `processStartEnvironment`: each PID's start instant, and what follows it. */
export function parseProcessRows(output) {
  const rows = new Map();
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const match = /^\s*(\d+)\s+(.{24})\s*(.*)$/.exec(line);
    const startedAt = match && parseProcessStart(match[2].trim());
    if (!startedAt) throw new Error(`Cannot read when a process started: ${line.trim()}`);
    rows.set(Number(match[1]), { startedAt, rest: match[3].trim() });
  }
  return rows;
}

/**
 * The start a record holds. Lock and receipt records hold the instant in
 * `startedAt` and caller-locale text in `identity` or `processIdentity`;
 * runtime handoff and service records hold caller-locale text in `startedAt`
 * and the instant in `startInstant`; native receipts written before either hold
 * text in `birth`.
 */
export const recordedProcessStart = record =>
  record?.startInstant ?? record?.birth ?? record?.startedAt ?? record?.processIdentity ?? record?.identity;

/**
 * Whether a process that started at the instant `observed` is the one recorded
 * as started at `recorded`: `same`, `other` or `unknown`. A recorded instant
 * compares exactly. Recorded text is `lstart` of its writer's locale and time
 * zone; every zone is a multiple of 15 minutes from UTC, from 12 hours behind
 * it to 14 ahead.
 */
export function compareProcessStart(recorded, observed) {
  if (typeof recorded !== 'string') return 'unknown';
  if (INSTANT.test(recorded)) return recorded === observed ? 'same' : 'other';
  const local = parseProcessStart(recorded.slice(0, 24).trim());
  if (!local) return 'unknown';
  const offset = (Date.parse(local) - Date.parse(observed)) / 60_000;
  return offset % 15 === 0 && offset >= -12 * 60 && offset <= 14 * 60 ? 'same' : 'other';
}

/**
 * Whether two records name one process: `same`, `other` or `unknown`. Two
 * instants or two texts compare exactly; an instant and a text compare as
 * `compareProcessStart` does.
 */
export function compareProcessRecords(left, right) {
  if (!left?.pid || left.pid !== right?.pid) return 'other';
  const a = recordedProcessStart(left), b = recordedProcessStart(right);
  if (typeof a !== 'string' || typeof b !== 'string') return 'unknown';
  if (INSTANT.test(b)) return compareProcessStart(a, b);
  if (INSTANT.test(a)) return compareProcessStart(b, a);
  return a === b ? 'same' : 'other';
}
