import fs from "node:fs";
import path from "node:path";

/**
 * A preview's last interaction is the modification time of one file in its root.
 * The daemon, launch and refresh each write one byte in place, so the kernel sets
 * the time and orders their writes, no partial record can exist, and nothing else
 * in the root is touched. Opening the file never creates its directory.
 */
const INTERACTION_FILE = "last-interaction";

export type InteractionWrite = { ok: true } | { ok: false; error: string };

/**
 * `missing`: nothing at this root has recorded an interaction, as for a preview
 * launched before the record existed. `unreadable`: there may be a record, but it
 * cannot be read. Neither says that the preview is unused.
 */
export type LastInteraction =
  | { ok: true; at: number }
  | { ok: false; error: "missing" | "unreadable"; detail: string };

/** Record an interaction with the preview at `root` now. The time never moves back, even when the clock does. */
export function recordInteraction(root: string): InteractionWrite {
  let fd: number | null = null;
  try {
    fd = fs.openSync(
      path.join(root, INTERACTION_FILE),
      fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      0o600,
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, error: `${INTERACTION_FILE} is not a regular file` };
    if (stat.mtimeMs <= Date.now()) fs.writeSync(fd, "\n", 0);
    return { ok: true };
  } catch (thrown) {
    return { ok: false, error: String(thrown) };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** The last interaction with the preview at `root`, in milliseconds since the epoch. One `lstat`; needs no daemon or ledger. */
export function readLastInteraction(root: string): LastInteraction {
  const file = path.join(root, INTERACTION_FILE);
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { ok: false, error: "missing", detail: file };
    if (!stat.isFile()) return { ok: false, error: "unreadable", detail: `${file} is not a regular file` };
    return { ok: true, at: stat.mtimeMs };
  } catch (thrown) {
    return { ok: false, error: "unreadable", detail: String(thrown) };
  }
}
