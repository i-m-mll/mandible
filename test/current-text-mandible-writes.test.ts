import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setSetting } from "../src/client-auth/settings-kv.js";
import { setDb, type Db } from "../src/db.js";
import { createBriefingBundle } from "../src/feedback/briefing-bundles.js";
import { parseBriefingCompositionRequest, publishBriefingCompositionRun,
  registerBriefingDestinationRoute } from "../src/feedback/briefing-composer.js";
import { bindBriefingDestinationOwner, createBriefingGroup } from "../src/feedback/briefing-groups.js";
import { publishBriefingFromArtifactVersion, recordBriefingCurrentRound } from "../src/feedback/briefings.js";
import { recordArtifactCurrentVersion } from "../src/artifact-current-text.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { deleteArtifactDraft, getArtifactDraft, publishArtifactDraft, recordArtifactVersion,
  saveArtifactDraft } from "../src/provider-artifacts.js";
import { createUser } from "../src/users/store.js";
import { configureFixtureGit } from "./helpers/fixture-git-config.js";
import { createMigratedDbWithSeeds } from "./helpers/ledger-fixtures.js";
import { preparedGitFixture } from "./helpers/prepared-git-fixture.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

const runGit = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 10_000 }).trim();

function commitFile(repo: string, file: string, text: string, message: string): string {
  fs.writeFileSync(path.join(repo, file), text);
  runGit(repo, "add", file);
  runGit(repo, "commit", "-q", "-m", message);
  return runGit(repo, "rev-parse", "HEAD");
}

/** main has base.md; `side` alone adds doc.md and other.md until a test merges it. */
const history = preparedGitFixture("current-text-writes", (repo) => {
  runGit(repo, "init", "-q", "-b", "main");
  configureFixtureGit(repo, "Fixture", "fixture@example.invalid");
  commitFile(repo, "base.md", "Base.\n", "base");
  runGit(repo, "switch", "-q", "-c", "side");
  commitFile(repo, "other.md", "Other.\n", "other");
  const side = commitFile(repo, "doc.md", "# Doc\n\n## Changes\n", "doc");
  runGit(repo, "switch", "-q", "main");
  return { side };
});

let root: string;
let repo: string;
let db: Db;
let projectId: string;
let operatorId: string;
let side: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(testRuntimeRoot, "current-text-writes-"));
  repo = path.join(root, "repo");
  ({ side } = history.copyInto(repo));
  const seeded = createMigratedDbWithSeeds({ operator: { slug: "reviewer", display_name: "Reviewer" }, setGlobal: true });
  db = seeded.db;
  setDb(db);
  operatorId = seeded.seeds.operator!.id;
  setSetting(db, "artifact_root", path.join(root, "artifacts"));
  projectId = addProject(db, { project_key: "current-text-writes" }).id;
  addOrUpdateCheckout(db, projectId, { root: repo, name: "current-text-writes", default_branch: "main" });
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const recordSide = (file: string) => recordArtifactVersion(db, { source_kind: "tracked_repo", custody_mode: "git",
  project: projectId, commit: side, path: file }).artifact_version;
/** Land `side` on main and change doc.md there, so its current text is a text no version holds. */
const mergeSide = () => {
  runGit(repo, "merge", "-q", "--no-edit", "side");
  commitFile(repo, "doc.md", "# Doc\n\n## Changes\n\nLanded.\n", "land");
};
const shown = () => ({ commit: runGit(repo, "rev-parse", "main"), blob: runGit(repo, "rev-parse", "main:doc.md") });
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const draft = (version: { id: string; artifact_id: string }, content: string) =>
  saveArtifactDraft(db, { ref: version.artifact_id, base_version_id: version.id, content });
const refused = { code: "artifact_has_current_text" };

describe("Mandible writes no edits over a current text", () => {
  it("refuses drafts on an artifact with a current text, recorded or not, and drafts one absent from the branch", () => {
    const absent = recordSide("other.md");
    draft(absent, "Edited.\n");
    expect(publishArtifactDraft(db, { ref: absent.artifact_id }).result).toBeTruthy();

    const doc = recordSide("doc.md");
    draft(doc, "Pending.\n");
    mergeSide();
    const versions = count("artifact_version");

    expect(() => draft(doc, "Again.\n")).toThrowError(expect.objectContaining(refused));
    expect(() => publishArtifactDraft(db, { ref: doc.artifact_id })).toThrowError(expect.objectContaining(refused));
    expect(count("artifact_version")).toBe(versions);

    const current = recordArtifactCurrentVersion(db, doc.artifact_id, shown());
    if (!current.ok) throw new Error(current.error.message);
    expect(count("artifact_version")).toBe(versions + 1);
    const recorded = count("artifact_version");
    expect(() => draft(current.value, "Again.\n")).toThrowError(expect.objectContaining(refused));
    expect(() => publishArtifactDraft(db, { ref: doc.artifact_id })).toThrowError(expect.objectContaining(refused));
    expect(count("artifact_version")).toBe(recorded);

    expect(getArtifactDraft(db, doc.artifact_id)?.content).toBe("Pending.\n");
    expect(deleteArtifactDraft(db, doc.artifact_id)).toEqual({ deleted: true });
  });

  it("refuses a destination route over a current text before and after it is recorded as a round", () => {
    const viewer = { userId: operatorId, operator: true };
    const publisherId = createUser(db, { slug: "publisher", kind: "agent", display_name: "Publisher" }).id;
    const doc = recordSide("doc.md");
    const published = publishBriefingFromArtifactVersion(db, { briefing_key: "doc", title: "Doc",
      artifact_version_ref: doc.id, profile: "mandible-briefing.v3", responder_user_ids: [operatorId] });
    if (published.outcome === "active_candidates") throw new Error("publication unexpectedly conflicted");
    const bundle = createBriefingBundle(db, { name: "Base", briefingRefs: [published.briefing_id], viewer }, 100);
    const group = createBriefingGroup(db, { key: "docs", name: "Docs", currentBundleRef: bundle.id, bundleRefs: [], viewer }, 110);
    bindBriefingDestinationOwner(db, { logicalArtifactRef: doc.artifact_id, groupRef: group.id },
      { userId: operatorId, evidenceMethod: "api_token", credentialId: null }, viewer, 115);
    registerBriefingDestinationRoute(db, {
      route_key: "docs.changes", logical_artifact_id: doc.artifact_id, publication_mode: "reviewed-document",
      heading: "Changes", composer_kind: "deterministic", template_version: 1,
      contribution_template: "- {{summary}} ([evidence]({{evidence_ref}}))",
      slots: { summary: { type: "string", required: true, max_length: 200 } },
      limits: { max_contributions: 10, max_document_bytes: 10_000, max_directives: 0 },
    }, 120);
    const run = () => publishBriefingCompositionRun(db, parseBriefingCompositionRequest({
      schema: "mandible-briefing-composition@2", task_identity: "agent-schedule/daily-digest", run_id: "run-1",
      run_key: "run-key-1", source: { key: "docs", cursor: "cursor-1" },
      source_health: { source: "docs", status: "healthy", detail: null, observed_at: 10 },
      responder_user_ids: [operatorId], quiet_reason: null,
      inputs: [{ route_key: "docs.changes", expected_artifact_version_ref: doc.id, agentic_markdown: null }],
      contributions: [{ route_key: "docs.changes", change_id: "change-1", evidence_ref: "issue:abc1234",
        evidence_digest: "a".repeat(64), occurred_at: 9, slots: { summary: "A change" } }],
    }), publisherId, 200);
    const hasCurrentText = { code: "briefing_destination_has_current_text" };

    mergeSide();
    const versions = count("artifact_version");
    expect(run).toThrowError(expect.objectContaining(hasCurrentText));
    expect([count("artifact_version"), count("briefing_composition_runs")]).toEqual([versions, 0]);

    recordBriefingCurrentRound(db, published.briefing_id, shown(), viewer);
    const recorded = count("artifact_version");
    expect(run).toThrowError(expect.objectContaining(hasCurrentText));
    expect([count("artifact_version"), count("briefing_composition_runs")]).toEqual([recorded, 0]);
  });
});
