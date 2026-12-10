import * as childProcess from "node:child_process";
import { timeChildWait } from "./main-thread-work.js";

/**
 * The daemon's only synchronous child-process calls. Each one blocks the
 * thread until the child exits, so each is charged to the work that made it.
 */
export const spawnSync: typeof childProcess.spawnSync = ((...args: Parameters<typeof childProcess.spawnSync>) =>
  timeChildWait(() => childProcess.spawnSync(...args))) as typeof childProcess.spawnSync;

export const execFileSync: typeof childProcess.execFileSync = ((...args: Parameters<typeof childProcess.execFileSync>) =>
  timeChildWait(() => childProcess.execFileSync(...args))) as typeof childProcess.execFileSync;
