/**
 * Filesystem identity that is written to disk and compared by a later process.
 * macOS reassigns `st_dev` per mount at boot, so it identifies nothing across a
 * reboot; the inode at the record's canonical path does. Readers compare `ino`
 * only and accept records with or without `dev`. The constructor still records
 * `dev` because installed predecessors require it when they read records this
 * code writes. Comparisons whose two sides are taken within one operation keep
 * `{dev, ino}` and do not use this module.
 */
export function durableIdentity(stat) {
  if (!Number.isSafeInteger(stat?.ino)) throw new Error('Filesystem identity requires an inode.');
  return Object.freeze({ dev: stat.dev, ino: stat.ino });
}

export function isDurableIdentity(value) {
  return Number.isSafeInteger(value?.ino);
}

/** `live` is a stat or another identity. */
export function sameDurableIdentity(recorded, live) {
  return isDurableIdentity(recorded) && isDurableIdentity(live) && recorded.ino === live.ino;
}
