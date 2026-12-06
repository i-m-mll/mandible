/**
 * @vitest-environment node
 *
 * Decision (a) of cfc66a6: a merge request into the protected branch that
 * renames a registered path moves its artifact when the merge completes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { artifactCurrentText } from "../src/artifact-current-text.js";
import { getArtifactCurrentSource } from "../src/artifact-source.js";
import { setSetting } from "../src/client-auth/settings-kv.js";
import type { Db } from "../src/db.js";
import { publishBriefingFromArtifactVersion } from "../src/feedback/briefings.js";
import { recordArtifactVersion } from "../src/provider-artifacts.js";
import { computeRequestMergeReviewMetadata } from "../src/request-context.js";
import { RequestQueue } from "../src/request-queue.js";
import { getOperator } from "../src/users/store.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import {
  REQUEST_MERGE_REVIEW, approvePausedFixtureRequest, completeFixturePublication, createMigratedDb, createRequestCheckRepo,
  git, registerWorkRepo, writeFile,
} from "./helpers/request-queue-fixtures.js";

function commit(repo: string, subject: string): string {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", subject]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function versions(db: Db, artifactId: string): string[] {
  return (db.prepare("SELECT id FROM artifact_version WHERE artifact_id = ? ORDER BY version_no").all(artifactId) as { id: string }[])
    .map(row => row.id);
}

/** A protected `doc.md` with an artifact and a briefing, and a reviewed branch that renames it to `renamed.md`. */
async function renameUnderReview(options: { claimDestination: boolean }) {
  const db = createMigratedDb();
  setSetting(db, "artifact_root", fs.mkdtempSync(path.join(os.tmpdir(), "mandible-rename-artifacts-")));
  const repo = createRequestCheckRepo();
  registerWorkRepo(db, repo);
  const { project_id } = db.prepare("SELECT project_id FROM ledger_project_checkouts WHERE root = ?")
    .get(fs.realpathSync(repo)) as { project_id: string };
  const projectKey = (db.prepare("SELECT project_key FROM ledger_projects WHERE id = ?").get(project_id) as { project_key: string }).project_key;
  writeFile(repo, "doc.md", "Reviewed text.\n");
  const base = commit(repo, "Add the document");
  const version = recordArtifactVersion(db, { source_kind: "tracked_repo", custody_mode: "git", project: project_id,
    commit: base, path: "doc.md" }).artifact_version;
  const briefing = publishBriefingFromArtifactVersion(db, { profile: "mandible-briefing.v3", title: "Document",
    artifact_version_ref: version.id, responder_user_ids: [getOperator(db)!.id] }).briefing_id;
  git(repo, ["switch", "-c", "feature/rename"]);
  git(repo, ["mv", "doc.md", "renamed.md"]);
  const head = commit(repo, "Rename the document");
  git(repo, ["switch", "main"]);
  const claimant = options.claimDestination
    ? recordArtifactVersion(db, { source_kind: "tracked_repo", custody_mode: "git", project: project_id,
      commit: head, path: "renamed.md" }).artifact_version.artifact_id : null;

  const queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false });
  const { changeReport } = await computeRequestMergeReviewMetadata(repo, "main", "feature/rename");
  const request = await queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", repo: projectKey, cwd: repo, target_repo_root: repo,
    command: "mandible auth merge feature/rename --into main", title: "Rename the document",
    base_branch: "main", head_branch: "feature/rename", merge_head_sha: head, change_report: changeReport, execution_mode: "daemon" });
  await approvePausedFixtureRequest(queue, request.id);
  const before = { versions: versions(db, version.artifact_id),
    rounds: db.prepare("SELECT id, artifact_version_id FROM briefing_rounds WHERE briefing_id = ? ORDER BY ordinal").all(briefing) };
  await completeFixturePublication(queue, request.id);
  await queue.drainFinalizers();
  return { db, queue, request: queue.getRequestExact(request.id)!, artifactId: version.artifact_id, claimant, briefing, before, project_id };
}

it("moves the artifact of a reviewed rename and keeps its history", async () => {
  const { db, queue, request, artifactId, briefing, before, project_id } = await renameUnderReview({ claimDestination: false });
  try {
    expect(request.status).toBe("completed");
    expect(request.merge_finalized_at).not.toBeNull();
    expect(getArtifactCurrentSource(db, artifactId)?.source).toEqual({ kind: "repo", project_id, path: "renamed.md" });
    expect(db.prepare("SELECT previous_source_json, actor FROM artifact_source_move WHERE artifact_id = ?").all(artifactId))
      .toEqual([{ previous_source_json: JSON.stringify({ kind: "repo", project_id, path: "doc.md" }), actor: `request:${request.id}` }]);
    expect(versions(db, artifactId)).toEqual(before.versions);
    expect(db.prepare("SELECT id, artifact_version_id FROM briefing_rounds WHERE briefing_id = ? ORDER BY ordinal").all(briefing)).toEqual(before.rounds);
    expect(artifactCurrentText(db, artifactId)?.path).toBe("renamed.md");
  } finally { await queue.dispose(); db.close(); }
});

it("completes the merge and moves nothing when another artifact claims the destination", async () => {
  const { db, queue, request, artifactId, claimant, project_id } = await renameUnderReview({ claimDestination: true });
  try {
    expect(request.status).toBe("completed");
    expect(request.merge_finalized_at).not.toBeNull();
    expect(getArtifactCurrentSource(db, artifactId)?.source).toEqual({ kind: "repo", project_id, path: "doc.md" });
    expect(getArtifactCurrentSource(db, claimant!)?.source).toEqual({ kind: "repo", project_id, path: "renamed.md" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM artifact_source_move").get()).toEqual({ n: 0 });
    expect(artifactCurrentText(db, artifactId)).toBeNull();
  } finally { await queue.dispose(); db.close(); }
});
