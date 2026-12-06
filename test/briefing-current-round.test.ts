// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/sse.js", () => ({ broadcast: vi.fn() }));

import { setSetting } from "../src/client-auth/settings-kv.js";
import type { Db } from "../src/db.js";
import { publishBriefingFromArtifactVersion } from "../src/feedback/briefings.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { recordArtifactVersion } from "../src/provider-artifacts.js";
import { registerBriefingRoutes } from "../src/routes/briefing.js";
import { PRODUCTION_EFFECTS } from "../src/security/effect-policy.js";
import { Router, type ClientAuthGate, type ResolvedClientIdentity } from "../src/server.js";
import { createUser } from "../src/users/store.js";
import { configureFixtureGit } from "./helpers/fixture-git-config.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { fixtureOperatorSigning } from "./helpers/operator-signing-fixtures.js";
import { preparedGitFixture } from "./helpers/prepared-git-fixture.js";
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";

class SlugGate implements ClientAuthGate {
  constructor(private readonly db: () => Db) {}
  authenticate(credential: string | null | undefined): ResolvedClientIdentity | null {
    const user = credential ? this.db().prepare("SELECT id, slug FROM users WHERE slug = ?")
      .get(credential) as { id: string; slug: string } | undefined : undefined;
    return user ? { user_id: user.id, slug: user.slug, method: "api_token", credential_id: null, source: "in_process",
      effect_ceiling: PRODUCTION_EFFECTS } : null;
  }
  mode() { return "compat" as const; }
  recordUnattributedWrite() {}
}

const runGit = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 10_000 }).trim();

function commitFile(repo: string, text: string, message: string): string {
  fs.writeFileSync(path.join(repo, "doc.md"), text);
  runGit(repo, "add", "doc.md");
  runGit(repo, "commit", "-q", "-m", message);
  return runGit(repo, "rev-parse", "HEAD");
}

/** main holds doc "One." then "Two."; the briefing's only round holds "One.". */
const history = preparedGitFixture("briefing-current-round", (repo) => {
  runGit(repo, "init", "-q", "-b", "main");
  configureFixtureGit(repo, "Fixture", "fixture@example.invalid");
  const base = commitFile(repo, "One.\n", "base");
  commitFile(repo, "Two.\n", "two");
  return { base };
});

let root: string;
let repo: string;
let db: Db;
let router: Router;
let projectId: string;
let briefingId: string;
let firstRoundId: string;

type Projection = {
  current: { commit: string; blob: string; round_id: string | null } | null;
  rounds: Array<{ id: string; ordinal: number }>;
  selected_round: { id: string; document: { source: string } } | null;
  selected_current: { commit: string; blob: string; document: { source: string } } | null;
};

const read = async (query = "") => {
  const response = await router.invoke({ method: "GET", url: `/api/briefings/${briefingId}${query}`, credential: "human" });
  expect(response.status).toBe(200);
  return response.body as Projection;
};
const recordCurrent = (shown: { commit: string; blob: string }, credential = "human") =>
  router.invoke({ method: "POST", url: `/api/briefings/${briefingId}/current/round`, credential, body: shown });
const counts = () => ({
  versions: (db.prepare("SELECT COUNT(*) AS n FROM artifact_version").get() as { n: number }).n,
  rounds: (db.prepare("SELECT COUNT(*) AS n FROM briefing_rounds").get() as { n: number }).n,
});
const versionAt = (commit: string) => recordArtifactVersion(db, { source_kind: "tracked_repo", custody_mode: "git",
  project: projectId, commit, path: "doc.md" }).artifact_version;
const roundText = (roundId: string) => (db.prepare(`SELECT av.content_hash FROM briefing_rounds r
  JOIN artifact_version av ON av.id = r.artifact_version_id WHERE r.id = ?`).get(roundId) as { content_hash: string }).content_hash;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(testRuntimeRoot, "briefing-current-round-"));
  repo = path.join(root, "repo");
  const { base } = history.copyInto(repo);
  db = migratedMemoryDb();
  setSetting(db, "artifact_root", path.join(root, "artifacts"));
  const humanId = createUser(db, { slug: "human", kind: "human", display_name: "Human" }).id;
  createUser(db, { slug: "outsider", kind: "human", display_name: "Outsider" });
  setSetting(db, "user.operator_id", humanId);
  projectId = addProject(db, { project_key: "briefing-current-round" }).id;
  addOrUpdateCheckout(db, projectId, { root: repo, name: "briefing-current-round", default_branch: "main" });
  const published = publishBriefingFromArtifactVersion(db, { profile: "mandible-briefing.v3", title: "Doc",
    briefing_key: "doc", artifact_version_ref: versionAt(base).id, responder_user_ids: [humanId] });
  if (published.outcome === "active_candidates") throw new Error("fixture conflict");
  briefingId = published.briefing_id;
  firstRoundId = published.round_id;
  router = new Router({ clientAuth: new SlugGate(() => db) });
  registerBriefingRoutes(router, db, inlineLedgerReader(() => db), fixtureOperatorSigning(db));
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("briefing rounds from the current text", () => {
  it("shows Current without writing, and binds a round to exactly the shown text, once", async () => {
    const before = counts();
    const viewed = await read("?round=current");
    expect(viewed).toMatchObject({ current: { round_id: null }, selected_round: null,
      selected_current: { document: { source: "Two.\n", comparison_base: { source: "One.\n" } } } });
    expect(counts()).toEqual(before);

    const shown = { commit: viewed.current!.commit, blob: viewed.current!.blob };
    const recorded = await recordCurrent(shown);
    expect(recorded).toMatchObject({ status: 201, body: { outcome: "round_added" } });
    const roundN = (recorded.body as { round_id: string }).round_id;
    expect(await recordCurrent(shown)).toMatchObject({ status: 200, body: { round_id: roundN } });
    expect(counts().rounds).toBe(before.rounds + 1);
    expect(await read("?round=current")).toMatchObject({ current: { round_id: roundN }, selected_current: null,
      selected_round: { id: roundN, document: { source: "Two.\n" } } });

    commitFile(repo, "Three.\n", "three");
    expect(await read("?round=current")).toMatchObject({ current: { round_id: null },
      selected_current: { document: { source: "Three.\n" } } });
    expect(await read(`?round=${roundN}`)).toMatchObject({ selected_round: { id: roundN, document: { source: "Two.\n" } } });
    expect(await recordCurrent(shown)).toMatchObject({ status: 200, body: { round_id: roundN } });
    expect(roundText(roundN)).not.toBe(roundText(firstRoundId));
    expect(counts().rounds).toBe(before.rounds + 1);
  });

  it("selects Current by default, as its round once recorded", async () => {
    const viewed = await read();
    expect(viewed).toMatchObject({ current: { round_id: null }, selected_round: null,
      selected_current: { document: { source: "Two.\n" } } });
    const recorded = await recordCurrent({ commit: viewed.current!.commit, blob: viewed.current!.blob });
    const roundN = (recorded.body as { round_id: string }).round_id;
    expect(await read()).toMatchObject({ current: { round_id: roundN }, selected_current: null, selected_round: { id: roundN } });
  });

  it("makes a proposal round the Current round once its text is merged", async () => {
    runGit(repo, "switch", "-q", "-c", "feature");
    const proposalCommit = commitFile(repo, "Four.\n", "four");
    runGit(repo, "switch", "-q", "main");
    const published = publishBriefingFromArtifactVersion(db, { profile: "mandible-briefing.v3", title: "Doc",
      target_briefing_ref: briefingId, viewer: { userId: "", operator: true }, artifact_version_ref: versionAt(proposalCommit).id,
      responder_user_ids: [] });
    if (published.outcome === "active_candidates") throw new Error("fixture conflict");
    expect(await read()).toMatchObject({ current: { round_id: null }, selected_round: { id: published.round_id } });

    runGit(repo, "merge", "-q", "--no-ff", "-m", "merge feature", "feature");
    const before = counts();
    expect(await read()).toMatchObject({ current: { round_id: published.round_id }, selected_round: { id: published.round_id } });
    expect(counts()).toEqual(before);
  });

  it("refuses a caller who may not annotate the briefing", async () => {
    const current = (await read()).current!;
    const before = counts();
    expect((await recordCurrent({ commit: current.commit, blob: current.blob }, "outsider")).status).toBe(404);
    expect(counts()).toEqual(before);
  });
});
