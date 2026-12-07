import { afterEach, beforeEach, expect, it } from "vitest";
import { setSetting } from "../src/client-auth/settings-kv.js";
import type { Db } from "../src/db.js";
import { createBriefingBundle } from "../src/feedback/briefing-bundles.js";
import { requestBriefingGroups } from "../src/feedback/briefing-group-context.js";
import { createBriefingGroup, readBriefingGroup } from "../src/feedback/briefing-groups.js";
import { publishBriefingFromArtifactVersion, resolveBriefingId } from "../src/feedback/briefings.js";
import { readRequestReview } from "../src/feedback/request-review.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { recordArtifactVersion } from "../src/provider-artifacts.js";
import { computeRequestMergeReviewMetadata } from "../src/request-context.js";
import { RequestQueue } from "../src/request-queue.js";
import { createUser } from "../src/users/store.js";
import { migratedFileDb } from "./helpers/ledger-fixtures.js";
import { createNoopHookManager } from "./helpers/noop-hook-manager.js";
import { REQUEST_MERGE_REVIEW, createRequestCheckRepo, git, registerWorkRepo, uniqueMissingPath, writeFile } from "./helpers/request-queue-fixtures.js";

let db: Db;
let queue: RequestQueue;
let viewer: { userId: string; operator: true };

beforeEach(() => {
  db = migratedFileDb(uniqueMissingPath("briefing-group-sources.db"));
  queue = new RequestQueue({ db, hookManager: createNoopHookManager(), backgroundMaintenance: false,
    executor: async () => { throw new Error("No request runs in this test"); } });
  const operator = createUser(db, { slug: "operator", kind: "human", display_name: "Operator" });
  setSetting(db, "user.operator_id", operator.id);
  viewer = { userId: operator.id, operator: true };
});

afterEach(() => db.close());

function commit(repo: string, subject: string) {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", subject]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function project(key: string) {
  const root = createRequestCheckRepo();
  registerWorkRepo(db, root);
  const { id } = addProject(db, { project_key: key });
  addOrUpdateCheckout(db, id, { root, default_branch: "main" });
  return { id, key, root };
}

/** A briefing on `path` of the project, published from the file at `commit`. */
function repositoryBriefing(target: ReturnType<typeof project>, path: string, commitSha: string, title: string) {
  const version = recordArtifactVersion(db, { source_kind: "tracked_repo", custody_mode: "git",
    project: target.id, commit: commitSha, path }).artifact_version;
  const briefingId = publishBriefingFromArtifactVersion(db, { profile: "mandible-briefing.v3", title,
    artifact_version_ref: version.id, responder_user_ids: [viewer.userId] }).briefing_id!;
  return { briefingId, artifactId: version.artifact_id };
}

async function submitMerge(target: ReturnType<typeof project>, edit: () => void) {
  git(target.root, ["switch", "-c", "feature/review"]);
  edit();
  const head = commit(target.root, "Change the instructions");
  git(target.root, ["switch", "main"]);
  const { changeReport } = await computeRequestMergeReviewMetadata(target.root, "main", "feature/review");
  const request = await queue.submit({ ...REQUEST_MERGE_REVIEW, type: "merge", repo: target.key, cwd: target.root,
    target_repo_root: target.root, command: "mandible request merge feature/review --into main", title: `Review ${target.key}`,
    base_branch: "main", head_branch: "feature/review", merge_head_sha: head, change_report: changeReport }, viewer.userId);
  git(target.root, ["branch", "-D", "feature/review"]);
  return request;
}

function group(briefingIds: string[], proposalIds: string[] = []) {
  const base = createBriefingBundle(db, { name: "Base", briefingRefs: briefingIds, viewer });
  const proposal = proposalIds.length ? [createBriefingBundle(db, { name: "Proposal", briefingRefs: proposalIds, viewer }).id] : [];
  return createBriefingGroup(db, { key: "policy", name: "Policy", currentBundleRef: base.id, bundleRefs: proposal, viewer });
}

it("lists merge requests that change or rename a member's file in its own project only", async () => {
  const first = project("first");
  const second = project("second");
  writeFile(first.root, "edited.md", "Edited.\n");
  writeFile(first.root, "moved.md", "Moved.\n");
  const firstBase = commit(first.root, "First documents");
  writeFile(second.root, "edited.md", "Other project.\n");
  commit(second.root, "Second document");
  const edited = repositoryBriefing(first, "edited.md", firstBase, "Edited");
  const moved = repositoryBriefing(first, "moved.md", firstBase, "Moved");
  const { id: groupId } = group([edited.briefingId, moved.briefingId]);

  const editRequest = await submitMerge(first, () => writeFile(first.root, "edited.md", "Edited again.\n"));
  const renameRequest = await submitMerge(first, () => git(first.root, ["mv", "moved.md", "renamed.md"]));
  const elsewhere = await submitMerge(second, () => writeFile(second.root, "edited.md", "Other edit.\n"));

  const proposals = readBriefingGroup(db, groupId, viewer).request_proposals;
  expect(proposals.map(proposal => [proposal.request_id, proposal.members.map(member => member.path)])).toEqual([
    [editRequest.id, ["edited.md"]],
    [renameRequest.id, ["moved.md"]],
  ]);
  expect(proposals.some(proposal => proposal.request_id === elsewhere.id)).toBe(false);
  expect(readBriefingGroup(db, groupId, viewer).current?.layout[0]).toMatchObject({
    kind: "briefing", source: { project_id: first.id, project_key: "first", path: "edited.md" },
  });
});

it("reports the groups and briefings a request changes without writing on read", async () => {
  const target = project("context");
  writeFile(target.root, "policy.md", "Policy.\n");
  writeFile(target.root, "other.md", "Other.\n");
  const base = commit(target.root, "Policy");
  const { briefingId } = repositoryBriefing(target, "policy.md", base, "Policy");
  const { briefingId: otherId } = repositoryBriefing(target, "other.md", base, "Other");
  group([briefingId, otherId]);
  const request = await submitMerge(target, () => writeFile(target.root, "policy.md", "Proposed policy.\n"));
  const rounds = () => db.prepare("SELECT count(*) AS n FROM review_rounds").get() as { n: number };
  const before = rounds();

  const groups = requestBriefingGroups(db, request);
  await readRequestReview(db, request, viewer.userId);
  expect(groups).toEqual([{ group_key: "policy", name: "Policy", members: [
    { briefing_ref: expect.any(String), title: "Policy", path: "policy.md", file_indexes: [0] },
  ] }]);
  expect(resolveBriefingId(db, groups[0]!.members[0]!.briefing_ref, viewer)).toBe(briefingId);
  expect(rounds()).toEqual(before);
});

it("compares a proposal with the Base member's branch text, not its older round", () => {
  const target = project("texts");
  writeFile(target.root, "policy.md", "One.\n");
  const one = commit(target.root, "One");
  const base = repositoryBriefing(target, "policy.md", one, "Policy");
  writeFile(target.root, "policy.md", "Two.\n");
  const two = commit(target.root, "Two");
  const landed = recordArtifactVersion(db, { source_kind: "tracked_repo", custody_mode: "git", artifact_id: base.artifactId,
    project: target.id, commit: two, path: "policy.md" }).artifact_version;
  const proposed = publishBriefingFromArtifactVersion(db, { profile: "mandible-briefing.v3", title: "Policy proposal",
    artifact_version_ref: landed.id, responder_user_ids: [viewer.userId], distinct_reason: "Proposal copy",
    creation_provenance: { actor_user_id: viewer.userId, evidence_method: "local_default", credential_id: null } }).briefing_id!;
  const { id: groupId } = group([base.briefingId], [proposed]);

  expect(readBriefingGroup(db, groupId, viewer).proposal_changes[0]?.members).toEqual([]);
});
