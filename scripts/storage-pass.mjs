/**
 * One slice of a storage pass, in class order and then key order.
 *
 * A storage class is `{ name, entries }`. `entries()` lists every entry of the
 * class as `{ key, reconcile }`. The key is unique in its class and does not
 * change while the entry exists, whatever state it is in; `reconcile()`
 * decides and acts under the entry's own locks and returns its rows, each with
 * an `action`. Three actions mean that the entry is not settled: `busy`, the
 * lock hold in `hold` is in the way; `interrupted`, the step named in
 * `reason` did not finish; and `cleanup-pending`, a disposal reported its own
 * failure. A class may use any other action for a settled entry. `report` hears
 * of each entry as it starts and as it ends, so that the caller knows which one
 * a killed slice was on.
 *
 * A slice that reaches `until` returns a cursor that resumes after its last
 * entry, so entries added or removed meanwhile never hide another. Each slice
 * reconciles at least one entry, so continuing from its cursor always ends. A
 * null cursor means every class has been covered.
 */
export async function runStorageSlice(classes, { cursor = null, until = Date.now() + 5000, report = () => {} } = {}) {
  const first = cursor ? classes.findIndex(({ name }) => name === cursor.storage) : 0;
  if (first < 0) throw new Error(`Unknown storage class: ${cursor.storage}`);
  const rows = [];
  let last = null;
  for (const { name, entries } of classes.slice(first)) {
    const listed = entries().sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    for (const { key, reconcile } of listed) {
      if (cursor?.storage === name && key <= cursor.after) continue;
      if (last && Date.now() >= until) return { rows, cursor: last };
      report({ event: 'start', storage: name, key });
      const reconciled = (await reconcile()).map(row => ({ storage: name, key, ...row }));
      report({ event: 'end', storage: name, key, rows: reconciled });
      rows.push(...reconciled);
      last = { storage: name, after: key };
    }
  }
  return { rows, cursor: null };
}

/**
 * The row fields for an entry that could not be reconciled, with `action` for
 * any error but a lock that could not be taken. Such a lock is `busy` only if
 * its hold is known: one whose owner cannot be read has no holder to wait for.
 */
export function failedRow(error, action = 'cleanup-pending') {
  const reason = String(error);
  if (error?.code !== 'PROCESS_LOCK_BUSY') return { action, reason };
  return error.hold ? { action: 'busy', reason, hold: error.hold } : { action: 'cleanup-pending', reason };
}
