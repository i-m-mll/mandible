/**
 * The current text of an artifact: the bytes of its registered repository file
 * at the head of its project's protected branch. Reading it writes nothing;
 * recording it binds exactly the (commit, blob) a viewer was shown.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { commitArtifactSourceMove, getArtifactCurrentSource, planArtifactSourceMove, sourceKey,
  type ArtifactLifecycleErrorCode } from "./artifact-source.js";
import { CommittedSourceUnavailableError, readCommittedReviewFiles, readCommittedReviewPath, retainReviewCommit } from "./artifact-commit-source.js";
import { decodeArtifactUtf8 } from "./artifact-content.js";
import type { CanonicalArtifactVersionRecord } from "./contracts.js";
import type { Db } from "./db.js";
import { isGitObjectId } from "./git-change-review.js";
import { getCanonicalArtifactVersion, recordArtifactVersion } from "./provider-artifacts.js";
import { requestGitEnv } from "./request-context.js";

/** The protected branch of a project is its default branch; `commit` is that branch's head. */
export type ProtectedHead = { project_id: string; project_key: string; root: string; branch: string; commit: string };

export type ArtifactCurrentText = { artifact_id: string; path: string; blob: string; head: ProtectedHead };

export type ShownText = { commit: string; blob: string };

export type RecordCurrentVersionError =
  | { code: "no_current_text"; message: string }
  | { code: "not_on_protected_branch"; message: string }
  | { code: "blob_mismatch"; message: string };

export type RecordCurrentVersionResult =
  | { ok: true; value: CanonicalArtifactVersionRecord }
  | { ok: false; error: RecordCurrentVersionError };

function git(root: string, args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync("git", ["--no-optional-locks", "--no-replace-objects", "-C", root, ...args], {
    env: requestGitEnv(), timeout: 15_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout.trim() };
}

/** Resolve the project's protected branch head, or null when no registered checkout can name it. */
export function protectedHead(db: Db, projectId: string): ProtectedHead | null {
  const project = db.prepare("SELECT project_key FROM ledger_projects WHERE id = ?").get(projectId) as { project_key: string } | undefined;
  if (!project) return null;
  const checkouts = db.prepare(`SELECT root, default_branch FROM ledger_project_checkouts
    WHERE project_id = ? AND default_branch != '' ORDER BY work_repo_id IS NOT ?, root`)
    .all(projectId, project.project_key) as Array<{ root: string; default_branch: string }>;
  for (const { root, default_branch: branch } of checkouts) {
    if (!fs.existsSync(root)) continue;
    const head = git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${branch}^{commit}`]);
    if (head.status === 0 && isGitObjectId(head.stdout)) {
      return { project_id: projectId, project_key: project.project_key, root, branch, commit: head.stdout };
    }
  }
  return null;
}

function regularBlob(root: string, commit: string, path: string): string | null {
  const entry = git(root, ["--literal-pathspecs", "ls-tree", "-z", commit, "--", path]);
  if (entry.status !== 0) throw new Error(`git ls-tree failed at ${commit}`);
  const match = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry.stdout);
  return match ? match[1] : null;
}

function repoSource(db: Db, artifactId: string): { project_id: string; path: string } | null {
  const state = getArtifactCurrentSource(db, artifactId);
  return state?.source?.kind === "repo" && !state.reconciliation_reason
    ? { project_id: state.source.project_id, path: state.source.path } : null;
}

/** The artifact's current text, or null when its registered source is not a regular file at the protected head. */
export function artifactCurrentText(db: Db, artifactId: string): ArtifactCurrentText | null {
  const source = repoSource(db, artifactId);
  const head = source && protectedHead(db, source.project_id);
  if (!source || !head) return null;
  const blob = regularBlob(head.root, head.commit, source.path);
  return blob ? { artifact_id: artifactId, path: source.path, blob, head } : null;
}

/** The bytes of a repository file at a named commit, or null when the path is not a regular file there. */
export function readArtifactTextAt(db: Db, at: { project_id: string; commit: string; path: string }): Buffer | null {
  return readCommittedReviewPath(db, { project: at.project_id, commit: at.commit, path: at.path }).bytes;
}

/** The bytes of several current texts of one project at one head, keyed by artifact id. */
export function readArtifactCurrentTexts(db: Db, texts: readonly ArtifactCurrentText[]): Map<string, Buffer> {
  if (texts.length === 0) return new Map();
  const [{ head: { project_id, commit } }] = texts;
  if (texts.some(text => text.head.project_id !== project_id || text.head.commit !== commit)) {
    throw new Error("A batch of current texts must share one project and one head");
  }
  const files = readCommittedReviewFiles(db, { project: project_id, commit, paths: [...new Set(texts.map(text => text.path))],
    maxFileBytes: Number.MAX_SAFE_INTEGER });
  const bytes = new Map(files.map(file => [file.path, file.bytes]));
  return new Map(texts.flatMap(text => bytes.has(text.path) ? [[text.artifact_id, bytes.get(text.path)!] as const] : []));
}

function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  const result = git(root, ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git merge-base failed for ${ancestor}`);
}

/** The newest version of the artifact whose bytes are `contentHash`: text identity is content. */
export function newestVersionWithContent(db: Db, artifactId: string, contentHash: string): CanonicalArtifactVersionRecord | null {
  const row = db.prepare(`SELECT id FROM artifact_version WHERE artifact_id = ? AND content_hash = ?
    ORDER BY version_no DESC LIMIT 1`).get(artifactId, contentHash) as { id: string } | undefined;
  return row ? getCanonicalArtifactVersion(db, row.id) : null;
}

/**
 * Bind the shown text to a version: the newest version with its bytes, or a
 * new Git-custody version pinned to the commit that last changed the path as
 * of the shown commit.
 */
export function recordArtifactCurrentVersion(db: Db, artifactId: string, shown: ShownText): RecordCurrentVersionResult {
  const source = repoSource(db, artifactId);
  const head = source && protectedHead(db, source.project_id);
  if (!source || !head) return { ok: false, error: { code: "no_current_text", message: "Artifact has no protected repository source" } };
  if (!isGitObjectId(shown.commit) || git(head.root, ["cat-file", "-e", `${shown.commit}^{commit}`]).status !== 0
      || !isAncestor(head.root, shown.commit, head.commit)) {
    return { ok: false, error: { code: "not_on_protected_branch", message: "Shown commit is not on the protected branch" } };
  }
  if (regularBlob(head.root, shown.commit, source.path) !== shown.blob) {
    return { ok: false, error: { code: "blob_mismatch", message: "Shown blob is not the artifact's file at the shown commit" } };
  }
  const bytes = readArtifactTextAt(db, { ...source, commit: shown.commit })!;
  const contentHash = createHash("sha256").update(bytes).digest("hex");
  const existing = newestVersionWithContent(db, artifactId, contentHash);
  if (existing) return { ok: true, value: existing };
  const changed = git(head.root, ["log", "-1", "--format=%H", shown.commit, "--", source.path]);
  if (changed.status !== 0 || !isGitObjectId(changed.stdout)) throw new Error(`git log found no commit for ${source.path}`);
  return { ok: true, value: recordArtifactVersion(db, { source_kind: "tracked_repo", custody_mode: "git", artifact_id: artifactId,
    project: source.project_id, commit: changed.stdout, path: source.path }).artifact_version };
}

/** A version in Git custody at a commit that is not an ancestor of the protected head never was the branch's text. */
export function unmergedProposal(head: ProtectedHead, version: CanonicalArtifactVersionRecord): boolean {
  if (version.custody_mode !== "git" || !version.commit_sha) return false;
  if (version.source_project_id !== head.project_id) return true;
  return !isAncestor(head.root, version.commit_sha, head.commit);
}

export type ReviewedRename = { old_path: string; new_path: string };

export type ReviewedRenameMove = { artifact_id: string; from: string; to: string }
  & ({ moved: true } | { moved: false; code: ArtifactLifecycleErrorCode });

/**
 * Carry each reviewed rename of a registered path onto its artifact, after
 * the rename landed on the project's protected branch as `merge.commit`. A
 * destination another artifact claims leaves the source where it was.
 */
export function moveReviewedRenames(db: Db, merge: { project_id: string; branch: string; commit: string; actor: string },
  renames: readonly ReviewedRename[]): ReviewedRenameMove[] {
  const head = protectedHead(db, merge.project_id);
  if (!head || head.branch !== merge.branch) return [];
  return renames.flatMap(rename => {
    const from = sourceKey({ kind: "repo", project_id: merge.project_id, path: rename.old_path });
    const owner = db.prepare("SELECT artifact_id, revision FROM artifact_source WHERE source_json = ? AND reconciliation_reason IS NULL")
      .all(from) as Array<{ artifact_id: string; revision: number }>;
    if (owner.length !== 1) return [];
    const absent = git(head.root, ["--literal-pathspecs", "ls-tree", "-z", merge.commit, "--", rename.old_path]);
    if (absent.status !== 0) throw new Error(`git ls-tree failed at ${merge.commit}`);
    if (absent.stdout) return [];
    const [{ artifact_id, revision }] = owner;
    const plan = planArtifactSourceMove(db, { artifact_id, expected_revision: revision, actor: merge.actor,
      source: { kind: "repo", project_id: merge.project_id, path: rename.new_path } });
    const moved = plan.ok ? commitArtifactSourceMove(db, plan.value) : plan;
    const outcome = { artifact_id, from: rename.old_path, to: rename.new_path };
    return [moved.ok ? { ...outcome, moved: true as const } : { ...outcome, moved: false as const, code: moved.error.code }];
  });
}

/**
 * Repository files pinned at a protected head, read back by their pinned
 * commit. A request review round stores the references and reads the bytes
 * whenever it is shown, so its documents never follow the branch.
 */
export function readPinnedRepositoryFiles<Reference extends { project_id: string; commit_sha: string | null; path: string }>(
  db: Db, references: readonly Reference[],
): Array<Reference & { content: string | null }> {
  const key = (project: string, commit: string) => JSON.stringify([project, commit]);
  const sources = new Map<string, { project: string; commit: string; paths: Set<string> }>();
  for (const { project_id, commit_sha, path } of references) {
    if (!commit_sha) continue;
    const source = sources.get(key(project_id, commit_sha)) ?? { project: project_id, commit: commit_sha, paths: new Set<string>() };
    source.paths.add(path);
    sources.set(key(project_id, commit_sha), source);
  }
  const content = new Map<string, Map<string, string | null>>();
  for (const [sourceKey, { paths, ...source }] of sources) {
    try {
      const files = readCommittedReviewFiles(db, { ...source, paths: [...paths], maxFileBytes: 1024 * 1024 });
      content.set(sourceKey, new Map(files.map(file => [file.path, decodeArtifactUtf8(file.bytes)])));
    } catch (error) {
      if (!(error instanceof CommittedSourceUnavailableError)) throw error;
    }
  }
  return references.map(reference => ({ ...reference,
    content: reference.commit_sha ? content.get(key(reference.project_id, reference.commit_sha))?.get(reference.path) ?? null : null }));
}

/** Keep each pinned protected head reachable after its branch moves on. */
export function retainPinnedHeads(heads: Iterable<ProtectedHead>): void {
  for (const head of heads) retainReviewCommit(head.root, head.commit);
}

/** The current-text bytes of several artifacts, with one head resolution and one read per project. */
export function readCurrentTextBytes(db: Db, artifactIds: Iterable<string>): Map<string, Buffer> {
  const byProject = new Map<string, Array<{ artifact_id: string; path: string }>>();
  for (const artifactId of new Set(artifactIds)) {
    const source = repoSource(db, artifactId);
    if (!source) continue;
    byProject.set(source.project_id, [...byProject.get(source.project_id) ?? [], { artifact_id: artifactId, path: source.path }]);
  }
  const result = new Map<string, Buffer>();
  for (const [projectId, sources] of byProject) {
    const head = protectedHead(db, projectId);
    if (!head) continue;
    const files = readCommittedReviewFiles(db, { project: projectId, commit: head.commit,
      paths: [...new Set(sources.map(source => source.path))], maxFileBytes: Number.MAX_SAFE_INTEGER });
    const bytes = new Map(files.map(file => [file.path, file.bytes]));
    for (const { artifact_id, path } of sources) if (bytes.has(path)) result.set(artifact_id, bytes.get(path)!);
  }
  return result;
}
