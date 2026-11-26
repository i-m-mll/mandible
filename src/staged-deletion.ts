import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { getDaemonLogger } from "./daemon-log.js";

/**
 * Removals in a repository rename what they delete into one staging directory
 * under its Git common dir, then delete it there in the background. The rename
 * is the commit point: it is fast, and once it returns the path is gone from
 * where anything reads it. Everything staged is unowned, so the rule needs no
 * record, and a crash mid-delete leaves only more of the same for the next
 * sweep.
 */
const STAGING_DIR = "mandible-removing";

/** The component whose removal staged a path, for attributing its deletion in logs. */
export type StagingSubsystem = "trash" | "acceptance";

/**
 * Staged names start with the subsystem that staged them. A name without a
 * known prefix predates the prefix, when only trash staged.
 */
function stagedName(subsystem: StagingSubsystem): string {
  return `${subsystem}.${randomUUID()}`;
}

function stagedSubsystem(name: string): StagingSubsystem {
  return name.startsWith("acceptance.") ? "acceptance" : "trash";
}

/** Canonical, so every caller in one repository keys the same jobs and guards. */
export function stagingDirectory(gitCommonDir: string): string {
  return path.join(fs.realpathSync(gitCommonDir), STAGING_DIR);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Staged paths whose removal has not committed yet. Deletion skips them, so a
 * refusal can still rename one back. The set is process-local: after a crash
 * nothing is uncommitted, and the next sweep deletes everything staged.
 */
const uncommittedStaging = new Set<string>();

interface DeletionJob { again: boolean; done: Promise<void> }

/** One background deletion per staging directory, keyed by its path. */
const deletionJobs = new Map<string, DeletionJob>();

/**
 * Delete everything under the staging directory in the background, joining
 * the job already running there. A path whose delete fails, such as one a
 * process keeps writing into, is left for the next job.
 */
function deleteStagedInBackground(dir: string, subsystem: StagingSubsystem): Promise<void> {
  const running = deletionJobs.get(dir);
  if (running) {
    running.again = true;
    return running.done;
  }
  const job: DeletionJob = { again: true, done: Promise.resolve() };
  deletionJobs.set(dir, job);
  job.done = (async () => {
    const attempted = new Set<string>();
    try {
      while (job.again) {
        job.again = false;
        let names: string[];
        try {
          names = await fs.promises.readdir(dir);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") return;
          throw error;
        }
        for (const name of names) {
          const staged = path.join(dir, name);
          if (attempted.has(staged) || uncommittedStaging.has(staged)) continue;
          attempted.add(staged);
          await deleteStaged(staged, stagedSubsystem(name));
        }
      }
    } catch (error) {
      getDaemonLogger()("warn", "staged_sweep_failed", { subsystem, path: dir, error: errorText(error) });
    } finally {
      deletionJobs.delete(dir);
    }
  })();
  return job.done;
}

async function deleteStaged(staged: string, subsystem: StagingSubsystem): Promise<void> {
  try {
    await fs.promises.rm(staged, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    getDaemonLogger()("warn", "staged_delete_failed", { subsystem, path: staged, error: errorText(error) });
  }
}

/** Start or join the background deletion of what earlier removals in this repository staged. */
export function sweepStaged(gitCommonDir: string, subsystem: StagingSubsystem): void {
  void deleteStagedInBackground(stagingDirectory(gitCommonDir), subsystem);
}

/**
 * Run a removal that stages into a fresh path it may still rename back from.
 * `remove` creates the staging directory. Nothing deletes the path while it
 * runs; once it resolves, the path is deleted in the background.
 */
export async function withStagedRemoval<T>(gitCommonDir: string, subsystem: StagingSubsystem, remove: (staged: string) => Promise<T>): Promise<T> {
  const dir = stagingDirectory(gitCommonDir);
  const staged = path.join(dir, stagedName(subsystem));
  uncommittedStaging.add(staged);
  let result: T;
  try {
    result = await remove(staged);
  } finally {
    uncommittedStaging.delete(staged);
  }
  void deleteStagedInBackground(dir, subsystem);
  return result;
}

/**
 * Remove each existing path by renaming it into the repository's staging
 * directory, then delete them in the background. Each rename commits on its
 * own; a path that does not exist is skipped. The paths must be on the same
 * filesystem as the Git common dir.
 */
export function removeInBackground(gitCommonDir: string, subsystem: StagingSubsystem, paths: readonly string[]): void {
  const dir = stagingDirectory(gitCommonDir);
  fs.mkdirSync(dir, { recursive: true });
  try {
    for (const target of paths) {
      try {
        fs.renameSync(target, path.join(dir, stagedName(subsystem)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } finally {
    void deleteStagedInBackground(dir, subsystem);
  }
}

/** Resolves once every background deletion running now has finished. */
export async function stagedDeletionsSettled(): Promise<void> {
  await Promise.all([...deletionJobs.values()].map((job) => job.done));
}
