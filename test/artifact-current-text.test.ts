import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { artifactCurrentText, readArtifactTextAt, recordArtifactCurrentVersion } from "../src/artifact-current-text.js";
import { setSetting } from "../src/client-auth/settings-kv.js";
import type { Db } from "../src/db.js";
import { publishBriefingFromArtifactVersion, readBriefing } from "../src/feedback/briefings.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { recordArtifactVersion } from "../src/provider-artifacts.js";
import { createUser } from "../src/users/store.js";
import { configureFixtureGit } from "./helpers/fixture-git-config.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { preparedGitFixture } from "./helpers/prepared-git-fixture.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

const runGit = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 10_000 }).trim();

function commitFile(repo: string, file: string, text: string, message: string): string {
  fs.writeFileSync(path.join(repo, file), text);
  runGit(repo, "add", file);
  runGit(repo, "commit", "-q", "-m", message);
  return runGit(repo, "rev-parse", "HEAD");
}

/** main: base (doc "One."), then a no-ff merge of `landed` (doc "Two."); `proposal` (doc "Proposed.") is never merged. */
const history = preparedGitFixture("current-text", (repo) => {
  runGit(repo, "init", "-q", "-b", "main");
  configureFixtureGit(repo, "Fixture", "fixture@example.invalid");
  fs.writeFileSync(path.join(repo, "other.txt"), "other\n");
  runGit(repo, "add", "other.txt");
  const base = commitFile(repo, "doc.md", "One.\n", "base");
  runGit(repo, "switch", "-q", "-c", "proposal");
  const proposal = commitFile(repo, "doc.md", "Proposed.\n", "proposal");
  runGit(repo, "switch", "-q", "-c", "landed", base);
  const landed = commitFile(repo, "doc.md", "Two.\n", "landed");
  runGit(repo, "switch", "-q", "main");
  runGit(repo, "merge", "-q", "--no-ff", "-m", "merge landed", "landed");
  return { base, proposal, landed };
});

let root: string;
let repo: string;
let db: Db;
let projectId: string;
let commits: { base: string; proposal: string; landed: string };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(testRuntimeRoot, "current-text-"));
  repo = path.join(root, "repo");
  commits = history.copyInto(repo);
  db = migratedMemoryDb();
  setSetting(db, "artifact_root", path.join(root, "artifacts"));
  projectId = addProject(db, { project_key: "current-text" }).id;
  addOrUpdateCheckout(db, projectId, { root: repo, name: "current-text", default_branch: "main" });
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const recordAt = (commit: string) => recordArtifactVersion(db, { source_kind: "tracked_repo", custody_mode: "git",
  project: projectId, commit, path: "doc.md" }).artifact_version;
const ledgerCounts = () => ({
  versions: (db.prepare("SELECT COUNT(*) AS n FROM artifact_version").get() as { n: number }).n,
  rounds: (db.prepare("SELECT COUNT(*) AS n FROM briefing_rounds").get() as { n: number }).n,
  refs: runGit(repo, "for-each-ref", "refs/mandible"),
});
const shownCurrent = (artifactId: string) => {
  const current = artifactCurrentText(db, artifactId)!;
  return { commit: current.head.commit, blob: current.blob };
};
const recorded = (artifactId: string, shown: { commit: string; blob: string }) => {
  const result = recordArtifactCurrentVersion(db, artifactId, shown);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

describe("artifact current text", () => {
  it("reads the protected head's bytes without writing to the ledger or the repository", () => {
    const artifactId = recordAt(commits.base).artifact_id;
    const before = ledgerCounts();
    const changed = commitFile(repo, "doc.md", "Three.\n", "change on main");
    const current = artifactCurrentText(db, artifactId)!;
    expect(current.head.commit).toBe(changed);
    expect(readArtifactTextAt(db, { project_id: projectId, commit: current.head.commit, path: current.path })?.toString()).toBe("Three.\n");
    expect(ledgerCounts()).toEqual(before);
  });

  it("records one version per text, pinned to the commit that changed the path", () => {
    const artifactId = recordAt(commits.base).artifact_id;
    const first = recorded(artifactId, shownCurrent(artifactId));
    expect(recorded(artifactId, shownCurrent(artifactId)).id).toBe(first.id);
    commitFile(repo, "other.txt", "moved\n", "unrelated");
    expect(recorded(artifactId, shownCurrent(artifactId)).id).toBe(first.id);
    expect(first.commit_sha).toBe(commits.landed);
    expect(ledgerCounts().versions).toBe(2);
  });

  it("returns the version recorded from a merged branch commit with the same bytes", () => {
    const artifactId = recordAt(commits.base).artifact_id;
    const feature = commitFile(repo, "doc.md", "Four.\n", "feature");
    runGit(repo, "reset", "-q", "--hard", "HEAD~1");
    const proposed = recordAt(feature);
    expect(commitFile(repo, "doc.md", "Four.\n", "land feature")).not.toBe(feature);
    const before = ledgerCounts().versions;
    expect(recorded(artifactId, shownCurrent(artifactId)).id).toBe(proposed.id);
    expect(ledgerCounts().versions).toBe(before);
  });

  it("refuses a shown text that is not the file on the protected branch, writing nothing", () => {
    const artifactId = recordAt(commits.base).artifact_id;
    const shown = shownCurrent(artifactId);
    const proposalBlob = runGit(repo, "rev-parse", `${commits.proposal}:doc.md`);
    const before = ledgerCounts();
    expect(recordArtifactCurrentVersion(db, artifactId, { ...shown, blob: proposalBlob }))
      .toMatchObject({ ok: false, error: { code: "blob_mismatch" } });
    expect(recordArtifactCurrentVersion(db, artifactId, { commit: commits.proposal, blob: proposalBlob }))
      .toMatchObject({ ok: false, error: { code: "not_on_protected_branch" } });
    expect(ledgerCounts()).toEqual(before);
  });

  it("compares a round with the text it replaces", () => {
    const humanId = createUser(db, { slug: "human", kind: "human", display_name: "Human" }).id;
    setSetting(db, "user.operator_id", humanId);
    const base = recordAt(commits.base);
    const proposal = recordAt(commits.proposal);
    const publish = (versionId: string) => publishBriefingFromArtifactVersion(db, { profile: "mandible-briefing.v3", title: "Doc",
      briefing_key: "current-text", artifact_version_ref: versionId, responder_user_ids: [humanId] });
    const comparison = (published: ReturnType<typeof publish>) => readBriefing(db, published.briefing_id,
      { actorUserId: humanId, operator: true, roundId: published.round_id! })!.selected_round!.document.comparison_base;
    publish(base.id);
    const proposed = publish(proposal.id);
    expect(comparison(proposed)).toMatchObject({ source: "Two.\n", target: { kind: "git_file", path: "doc.md" } });
    const current = publish(recorded(base.artifact_id, shownCurrent(base.artifact_id)).id);
    expect(comparison(current)).toMatchObject({ source: "One.\n", target: { kind: "artifact_version", artifact_version_id: base.id } });
  });
});
