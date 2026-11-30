import fs from 'node:fs';
import path from 'node:path';

export const STORAGE_FINDING_AGE_MS = 15 * 60 * 1000;
export const STORAGE_HOLD_FINDING_AGE_MS = 60 * 60 * 1000;

/** One hold of a lock, from when it is taken until it is released. */
export type LockHold = { id: string; lock: string; pid: number };
export type StorageRow = { storage: string; key: string; action: string; reason?: string; hold?: LockHold };
type EntryRef = { storage: string; key: string };
/** One hold with every entry waiting on it, or one entry that a pass could not settle. */
export type UnsettledRecord = { action: string; reason?: string; hold?: LockHold; entries: EntryRef[]; since: number };
/** What a pass found: each entry it reconciled, with its rows, and whether it covered every entry. */
export type StorageObservation = { entries: Array<EntryRef & { rows: StorageRow[] }>; complete: boolean };

const UNSETTLED_ACTIONS = new Set(['busy', 'interrupted', 'cleanup-pending']);
const entryId = ({ storage, key }: EntryRef) => JSON.stringify([storage, key]);
const recordId = ({ hold, entries }: Pick<UnsettledRecord, 'hold' | 'entries'>) => hold ? hold.id : entryId(entries[0]);

/**
 * The whole rule for an unsettled record, by its age since it was first seen. A
 * pass retries it every minute while it is young. It is a finding once an entry
 * is as old as that, or a hold is older than legitimate work keeps a lock; a
 * hold between the two ages waits for the passes that run anyway.
 */
export function unsettledDisposition({ hold, since }: UnsettledRecord, now: number): 'retry' | 'wait' | 'finding' {
  const age = now - since;
  if (age < STORAGE_FINDING_AGE_MS) return 'retry';
  return hold && age < STORAGE_HOLD_FINDING_AGE_MS ? 'wait' : 'finding';
}

/** When each unsettled record was first seen, kept in a file so that a restart does not reset it. */
export class UnsettledStorage {
  private records: Map<string, UnsettledRecord> | null = null;
  constructor(private readonly file: string) {}

  /** Records a pass. Throws when the file cannot be read or written; the records in memory are current either way. */
  record({ entries, complete }: StorageObservation, now: number): void {
    let failure: unknown = null;
    let before = this.records;
    if (!before) {
      before = new Map();
      try { for (const record of this.read()) before.set(recordId(record), record); }
      catch (error) { failure = error; }
    }
    const after = new Map<string, UnsettledRecord>();
    // A complete pass reconciled every listed entry, so any other is gone. An incomplete one says nothing about the rest.
    if (!complete) {
      const reconciled = new Set(entries.map(entryId));
      for (const [id, record] of before) {
        const rest = record.entries.filter(entry => !reconciled.has(entryId(entry)));
        if (rest.length) after.set(id, { ...record, entries: rest });
      }
    }
    for (const { storage, key, rows } of entries) for (const { action, reason, hold } of rows) {
      if (!UNSETTLED_ACTIONS.has(action)) continue;
      const entry = { storage, key };
      const id = recordId({ hold, entries: [entry] });
      const others = (after.get(id)?.entries ?? []).filter(other => entryId(other) !== entryId(entry));
      after.set(id, { action, reason, hold, entries: [...others, entry], since: before.get(id)?.since ?? now });
    }
    this.records = after;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const partial = `${this.file}.partial`;
    fs.writeFileSync(partial, JSON.stringify([...after.values()]));
    fs.renameSync(partial, this.file);
    if (failure) throw failure;
  }

  list(): UnsettledRecord[] { return [...this.records?.values() ?? []]; }

  private read(): UnsettledRecord[] {
    if (!fs.existsSync(this.file)) return [];
    const records: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (!Array.isArray(records) || !records.every(record => typeof record?.action === 'string' && Number.isFinite(record.since)
        && (record.hold === undefined || typeof record.hold?.id === 'string') && Array.isArray(record.entries) && record.entries.length > 0
        && record.entries.every((entry: Partial<EntryRef> | null) => typeof entry?.storage === 'string' && typeof entry.key === 'string'))) {
      throw new Error(`Unreadable unsettled storage record: ${this.file}`);
    }
    return records;
  }
}
