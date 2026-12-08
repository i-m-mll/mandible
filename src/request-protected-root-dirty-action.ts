/**
 * Issue 8ae6b5f — the protected-root dirty action recorded by merge requests
 * submitted while `--dirty-policy` existed: where someone's uncommitted work
 * went. Read-only history; issue 860330d removed the policies, since a merge
 * now leaves local edits it does not overlap in place.
 */

export interface ProtectedRootDirtyAction {
  policy: "allow-untracked" | "stash" | "branch-off";
  action: "allowed-untracked" | "stashed" | "branched-off";
  branch: string | null;
  worktree: string | null;
  stash: string | null;
  files: Array<{ status: string; path: string }>;
  message: string;
}
