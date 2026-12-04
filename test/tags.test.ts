import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MANAGED_REMINDER_SCHEMA } from "../src/contracts.js";
import { setDb, type Db } from "../src/db.js";
import { addProject } from "../src/ledger/project-registry.js";
import { parseManagedReminderCreateRequest } from "../src/managed-reminder-parser.js";
import { createManagedReminder } from "../src/managed-reminders.js";
import { listRequestHistorySummaries } from "../src/ledger-reads/request-history.js";
import { registerTagRoutes } from "../src/routes/tags.js";
import type { Router } from "../src/server.js";
import { parseTag, TAGGABLE_KINDS, type Tag, type TaggableKind } from "../src/tags/tag.js";
import { setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { createLedgerIssue, migratedMemoryDb } from "./helpers/ledger-fixtures.js";

let db: Db;
let router: Router;
let projectId: string;
let operatorId: string;

beforeEach(() => {
  db = migratedMemoryDb();
  setDb(db);
  projectId = addProject(db, { project_key: "tags", display_name: "Tags" }).id;
  const operator = setupOperator(db, { display_name: "Operator" });
  operatorId = operator.id;
  router = authenticatedTestRouter(operator);
  registerTagRoutes(router, db);
});

afterEach(() => db.close());

/** One row of every taggable kind, keyed by kind, with the ref a CLI user would type. */
function seedEveryKind(): Record<TaggableKind, { id: string; ref: string }> {
  const now = Date.now();
  const issue = createLedgerIssue(db, { project_id: projectId, alias: "tagissue" });
  db.prepare("INSERT INTO artifact (id, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run("artifact:0123456789abcdef0123456789abcdef", "tags-identity", now, now);
  db.prepare("INSERT INTO briefings (id, briefing_key, title, logical_artifact_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("briefing:fedcba9876543210", "tags-briefing", "Briefing", "artifact:0123456789abcdef0123456789abcdef", now, now);
  db.prepare("INSERT INTO requests (id, command, title, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("5a5a5a5a-0000-4000-8000-000000000001", "true", "Request", now, now, now + 1000);
  db.prepare("INSERT INTO ledger_request_issue_links (request_id, issue_id, created_at) VALUES (?, ?, ?)")
    .run("5a5a5a5a-0000-4000-8000-000000000001", issue.id, now);
  db.prepare("INSERT INTO conversations (id, source, source_hash, source_mtime, started_at, session_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run("c0c0c0c0-0000-4000-8000-000000000001", "codex", "hash", now, new Date(now).toISOString(), "c0c0c0c0-1111-4000-8000-000000000001");
  db.prepare("INSERT INTO spaces (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run("5bace000-0000-4000-8000-000000000001", projectId, "Space", now, now);
  const reminder = createManagedReminder(
    db,
    parseManagedReminderCreateRequest({
      schema: MANAGED_REMINDER_SCHEMA,
      idempotency_key: "tags",
      project: "tags",
      message: "check",
      predicate: { kind: "at", at: new Date(now + 3_600_000).toISOString() },
    }),
    { userId: operatorId, evidenceMethod: "api_token" },
    { projectId },
  ).reminder;
  return {
    issue: { id: issue.id, ref: "issue:tagissue" },
    artifact: { id: "artifact:0123456789abcdef0123456789abcdef", ref: "artifact:0123456789ab" },
    briefing: { id: "briefing:fedcba9876543210", ref: "[briefing:fedcba98]" },
    request: { id: "5a5a5a5a-0000-4000-8000-000000000001", ref: "request:5a5a5a5a" },
    conversation: { id: "c0c0c0c0-0000-4000-8000-000000000001", ref: "conversation:c0c0c0c0-1111-4000-8000-000000000001" },
    reminder: { id: reminder.id, ref: `reminder:${reminder.id}` },
    space: { id: "5bace000-0000-4000-8000-000000000001", ref: "space:5bace000" },
  };
}

async function post(url: string, body: unknown) {
  return router.invoke({ method: "POST", url, body }) as Promise<{ status: number; body: any }>;
}

function liveRows(tag: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM entity_tags WHERE tag = ? AND deleted_at IS NULL").get(tag) as { n: number }).n;
}

describe("parseTag", () => {
  it("normalizes to a fixed point and refuses what is not a subject", () => {
    const inputs = ["  Timeline ", "Data_Model", "a  -  b", "Ünïcode Tags", "v2-api", "x".repeat(40)];
    for (const input of inputs) {
      const once = parseTag(input);
      expect(once.ok).toBe(true);
      if (once.ok) expect(parseTag(once.value)).toEqual(once);
    }
    expect(parseTag("Data_Model  Store")).toEqual({ ok: true, value: "data-model-store" });
    for (const reserved of ["Bug", "in_progress", "Force Push", "wontfix", "urgent", "closed"]) {
      expect(parseTag(reserved)).toMatchObject({ ok: false, error: { code: "reserved" } });
    }
    for (const invalid of ["kind:bug", "a,b", "", "  ", "-lead", "x".repeat(41)]) {
      expect(parseTag(invalid).ok).toBe(false);
    }
    expect(parseTag("Artifacts", new Map([["artifacts", "artifact" as Tag]]))).toEqual({ ok: true, value: "artifact" });
  });
});

describe("/api/tags", () => {
  it("tags every taggable kind through one ref grammar", async () => {
    const entities = seedEveryKind();
    for (const kind of TAGGABLE_KINDS) {
      const response = await post("/api/tags", { ref: entities[kind].ref, tags: ["shared"], present: true });
      expect(response.status, kind).toBe(200);
      expect(response.body.entity).toEqual({ kind, id: entities[kind].id });
    }
    const listed = await router.invoke({ method: "GET", url: "/api/tags" }) as { body: { tags: Array<{ tag: string; count: number }> } };
    expect(listed.body.tags).toEqual([{ tag: "shared", count: TAGGABLE_KINDS.length }]);
  });

  it("shows a request its issues' tags without storing them, and refuses to remove them there", async () => {
    const entities = seedEveryKind();
    await post("/api/tags", { ref: entities.issue.ref, tags: ["timeline"], present: true });
    const read = await router.invoke({ method: "GET", url: `/api/tags?ref=${entities.request.ref}` }) as { body: any };
    expect(read.body.tags).toEqual(["timeline"]);
    expect(read.body.inherited).toEqual([{ tag: "timeline", from: [{ kind: "issue", id: entities.issue.id }] }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM entity_tags WHERE entity_kind = 'request'").get()).toEqual({ n: 0 });
    const removed = await post("/api/tags", { ref: entities.request.ref, tags: ["Timeline"], present: false });
    expect(removed.status).toBe(409);
    expect(liveRows("timeline")).toBe(1);
  });

  it("reports a tag new to the vocabulary with its near spellings", async () => {
    const entities = seedEveryKind();
    const first = await post("/api/tags", { ref: entities.issue.ref, tags: ["artifact"], present: true });
    expect(first.body.writes[0]).toMatchObject({ tag: "artifact", new_tag: true, nearest: [] });
    await post("/api/tags", { ref: entities.space.ref, tags: ["artifact"], present: true });
    const variant = await post("/api/tags", { ref: entities.artifact.ref, tags: ["Artifacts", "performance"], present: true });
    expect(variant.body.writes[0]).toMatchObject({ tag: "artifacts", new_tag: true, nearest: [{ tag: "artifact", count: 2 }] });
    expect(variant.body.writes[1]).toMatchObject({ tag: "performance", new_tag: true, nearest: [] });
    const reused = await post("/api/tags", { ref: entities.reminder.ref, tags: ["artifact"], present: true });
    expect(reused.body.writes[0]).toMatchObject({ new_tag: false, nearest: [] });
  });

  it("merges a spelling away for good", async () => {
    const entities = seedEveryKind();
    await post("/api/tags", { ref: entities.issue.ref, tags: ["artifacts", "artifact"], present: true });
    await post("/api/tags", { ref: entities.space.ref, tags: ["artifacts"], present: true });
    const merged = await post("/api/tags/merge", { from: "artifacts", into: "Artifact" });
    expect(merged.status).toBe(200);
    expect(liveRows("artifacts")).toBe(0);
    expect(liveRows("artifact")).toBe(2);
    const again = await post("/api/tags", { ref: entities.conversation.ref, tags: ["ARTIFACTS"], present: true });
    expect(again.body.writes[0]).toMatchObject({ tag: "artifact", alias: "artifacts", new_tag: false });
    expect(liveRows("artifacts")).toBe(0);
  });

  it("renames a tag back to a former name", async () => {
    const entities = seedEveryKind();
    await post("/api/tags", { ref: entities.issue.ref, tags: ["perf"], present: true });
    expect((await post("/api/tags/merge", { from: "perf", into: "performance" })).status).toBe(200);
    const back = await post("/api/tags/merge", { from: "performance", into: "perf" });
    expect(back.status).toBe(200);
    expect(liveRows("perf")).toBe(1);
    expect(liveRows("performance")).toBe(0);
    const again = await post("/api/tags", { ref: entities.space.ref, tags: ["performance"], present: true });
    expect(again.body.writes[0]).toMatchObject({ tag: "perf", alias: "performance" });
  });

  it("writes nothing when any tag of a write is invalid", async () => {
    const entities = seedEveryKind();
    const refused = await post("/api/tags", { ref: entities.issue.ref, tags: ["good", "bug"], present: true });
    expect(refused.status).toBe(400);
    expect(liveRows("good")).toBe(0);
  });
});

describe("request history ?tag=", () => {
  it("filters before the row limit, counting tags a request inherits from its issues", async () => {
    const issue = createLedgerIssue(db, { project_id: projectId, alias: "historyissue" });
    const insert = db.prepare(
      "INSERT INTO requests (id, command, title, status, created_at, updated_at, resolved_at, expires_at) VALUES (?, 'true', ?, 'completed', ?, ?, ?, ?)",
    );
    const ids = ["own", "inherited", "untagged-1", "untagged-2"].map((title, index) => {
      const id = `5a5a5a5a-0000-4000-8000-00000000000${index}`;
      insert.run(id, title, index, index, index, index + 1000);
      return id;
    });
    db.prepare("INSERT INTO ledger_request_issue_links (request_id, issue_id, created_at) VALUES (?, ?, 0)").run(ids[1], issue.id);
    await post("/api/tags", { ref: `request:${ids[0]}`, tags: ["history"], present: true });
    await post("/api/tags", { ref: `issue:${issue.id}`, tags: ["history"], present: true });

    const titles = (filter: { limit: number; tag?: Tag }) => listRequestHistorySummaries(db, filter).map((row) => row.title);
    expect(titles({ limit: 2 })).toEqual(["untagged-2", "untagged-1"]);
    expect(titles({ limit: 2, tag: "history" as Tag })).toEqual(["inherited", "own"]);
    expect(titles({ limit: 1, tag: "history" as Tag })).toEqual(["inherited"]);
  });
});
