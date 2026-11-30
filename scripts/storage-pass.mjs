/**
 * One slice of a storage pass, in class order and then key order.
 *
 * A storage class is `{ name, entries }`. `entries()` lists every entry of the
 * class as `{ key, reconcile }`. The key is unique in its class and does not
 * change while the entry exists, whatever state it is in; `reconcile()`
 * returns the entry's rows, each with an `action`. Two actions have a meaning
 * outside the class: `busy` (see `lockBusy`) asks for a retry, and
 * `cleanup-pending` is a finding.
 *
 * A slice that reaches `until` returns a cursor that resumes after its last
 * entry, so entries added or removed meanwhile never hide another. Each slice
 * reconciles at least one entry, so continuing from its cursor always ends. A
 * null cursor means every class has been covered.
 */
export async function runStorageSlice(classes, { cursor = null, until = Date.now() + 5000 } = {}) {
  const first = cursor ? classes.findIndex(({ name }) => name === cursor.storage) : 0;
  if (first < 0) throw new Error(`Unknown storage class: ${cursor.storage}`);
  const rows = [];
  let last = null;
  for (const { name, entries } of classes.slice(first)) {
    const listed = entries().sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    for (const { key, reconcile } of listed) {
      if (cursor?.storage === name && key <= cursor.after) continue;
      if (last && Date.now() >= until) return { rows, cursor: last };
      for (const row of await reconcile()) rows.push({ storage: name, ...row });
      last = { storage: name, after: key };
    }
  }
  return { rows, cursor: null };
}

/** Whether a process holds the lock. A lock whose owner record is unreadable has no holder to wait for. */
export const lockBusy = error => error?.code === 'PROCESS_LOCK_BUSY' && !error.ownerUnreadable;
