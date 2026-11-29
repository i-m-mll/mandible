import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setDb, type Db } from "../src/db.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { splitCommentAttachments } from "../src/ledger/comment-attachments.js";
import { addProject } from "../src/ledger/project-registry.js";
import { registerIssueRoutes } from "../src/routes/issues.js";
import { registerProviderRoutes } from "../src/routes/providers.js";
import type { Router } from "../src/server.js";
import { setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

let db: Db;
let router: Router;
let tempDir: string;
let issueId: string;

const fakeScanner = { getRepos: () => [], getRepoById: () => undefined, getBranches: () => [] } as never;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-comment-attachments-"));
  process.env.MANDIBLE_ARTIFACT_DIR = path.join(tempDir, "artifacts");
  db = migratedMemoryDb();
  const operator = setupOperator(db, { display_name: "Attachment test operator" });
  setDb(db);
  router = authenticatedTestRouter(operator);
  registerIssueRoutes(router as never, fakeScanner, undefined, inlineLedgerReader());
  registerProviderRoutes(router as never, inlineLedgerReader());
  addProject(db, { project_key: "alpha", remote_identity: "git@github.com:mll/alpha.git" });
  await router.invoke({ method: "POST", url: "/api/issues/alpha", body: { title: "Has attachments", body: "Body", kind: "feature", project: "alpha" } });
  issueId = (db.prepare("SELECT id FROM ledger_issues").get() as { id: string }).id;
});

afterEach(() => {
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
  delete process.env.MANDIBLE_ARTIFACT_DIR;
});

function upload(name: string, mediaType: string, bytes: Buffer) {
  return router.invoke({
    method: "POST",
    url: `/api/ledger/issues/${issueId}/attachments`,
    body: { name, media_type: mediaType, data_base64: bytes.toString("base64") },
  });
}

describe("issue comment attachments", () => {
  it("stores an upload as an artifact that a sent comment references and the issue lists", async () => {
    const note = await upload("notes.md", "text/markdown", Buffer.from("# Notes\n"));
    const image = await upload("shot.png", "image/png", PNG);
    expect(note.status).toBe(201);
    const noteRef = (note.body as { id: string }).id;
    const imageRef = (image.body as { id: string }).id;
    expect(noteRef).toMatch(/^artifact:[0-9a-f]{7,}$/);
    expect(imageRef).not.toBe(noteRef);

    const bytes = await router.invoke({ method: "GET", url: `/api/artifacts/${encodeURIComponent(imageRef)}/bytes` });
    expect(Buffer.compare(bytes.body as Buffer, PNG)).toBe(0);

    const sent = await router.invoke({
      method: "POST",
      url: `/api/ledger/issues/${issueId}/comments`,
      body: { body: "See attached", attachments: [noteRef, imageRef] },
    });
    expect(sent.status).toBe(200);
    const { body } = db.prepare("SELECT body FROM ledger_comments").get() as { body: string };
    expect(splitCommentAttachments(body)).toEqual({ text: "See attached", artifactRefs: [noteRef, imageRef] });

    const detail = sent.body as { associated_artifacts: Array<{ links: unknown[]; logical_name: string | null; refs: string[] }> };
    const linkedFor = (ref: string) => detail.associated_artifacts.find((artifact) => artifact.links.length > 0 && artifact.refs.includes(ref));
    expect(linkedFor(noteRef)?.logical_name).toBe("notes.md");
    expect(linkedFor(imageRef)?.logical_name).toBe("shot.png");
  });

  it("refuses bytes that do not match the declared type", async () => {
    const refused = await upload("shot.png", "image/png", Buffer.from("not an image"));
    expect(refused.status).toBe(400);
  });
});
