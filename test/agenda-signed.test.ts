// Signed agendas: the property is fixed at creation, one Touch ID match signs
// every signed-agenda submission of a send, each verifies by membership in the
// one statement, and submissions to other agendas in the send stay unsigned.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AmbientProviderIdentity } from "../src/ambient-provider-identity.js";
import { AgendaTurns } from "../src/agenda/turn-check.js";
import type { AgendaItem } from "../src/contracts.js";
import { setDb, type Db } from "../src/db.js";
import { verifyReviewSubmission } from "../src/feedback/review-attestation.js";
import { commitReviewSubmission, prepareReviewSubmission } from "../src/feedback/review-store.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import type { OperatorSigningAuthority } from "../src/operator-signing/authority.js";
import { registerAgendaRoutes } from "../src/routes/agenda.js";
import type { Router } from "../src/server.js";
import { setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { enrolledFixtureSigning, SoftwareOperatorSigner } from "./helpers/operator-signing-fixtures.js";

const ORIGIN = "https://preview-test.mandible.localhost:19421";
const KEEPER = "6f1e2d3c-0000-4000-8000-00000000000a";
const OTHER = "6f1e2d3c-0000-4000-8000-00000000000b";
const keeper: AmbientProviderIdentity = { provider: "claude", agent_id: KEEPER, session_id: KEEPER };
const other: AmbientProviderIdentity = { provider: "claude", agent_id: OTHER, session_id: OTHER };
const VERDICT = ':::spec-item{key="go" type="verdict" required="true"}\nGo?\n:::\n';

let db: Db;
let operator: ReturnType<typeof setupOperator>;
let operatorId: string;
let signer: SoftwareOperatorSigner;
let signing: OperatorSigningAuthority | null;

async function call(method: string, url: string, body?: unknown, from: AmbientProviderIdentity | null = null) {
  const router: Router = authenticatedTestRouter(operator);
  registerAgendaRoutes(router, db, inlineLedgerReader(() => db), ORIGIN, new AgendaTurns(), async () => undefined, signing);
  const response = await router.invoke({ method, url, ...(body === undefined ? {} : { body }), ...(from ? { ambient_identity: from } : {}) });
  return { status: response.status, body: response.body as any };
}

const add = async (from: AmbientProviderIdentity, title: string): Promise<AgendaItem> =>
  (await call("POST", "/api/agenda/items", { kind: "ask", title, body: VERDICT }, from)).body.item;
const shown = async (item: AgendaItem) => (await call("GET", `/api/agenda/items/agenda-item:${item.id}`)).body;

async function answer(item: AgendaItem, verdict: "keep" | "dismiss") {
  const current = (await shown(item)).item as AgendaItem;
  const answered = await call("POST", `/api/agenda/items/agenda-item:${item.id}/answers`, { round_id: current.round_id, key: "go",
    mutation: { operation: "set", expected_response_event_id: null, value: { verdict } } });
  expect(answered.status).toBe(201);
  return ((await shown(item)).item as AgendaItem).review.pending;
}

const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
const noticeText = (session: string) => (db.prepare("SELECT text FROM notifications WHERE recipient_id = ?").get(session) as { text: string }).text;

beforeEach(async () => {
  db = migratedMemoryDb();
  setDb(db);
  operator = setupOperator(db, { display_name: "Operator", email: "op@example.test" });
  operatorId = operator.id;
  signer = new SoftwareOperatorSigner();
  signing = await enrolledFixtureSigning(db, signer);
});

afterEach(() => db.close());

describe("signed agendas", () => {
  it("are signed from their creation by name, and refuse a later --signed on an unsigned agenda", async () => {
    const created = await call("POST", "/api/agenda/take", { named: "harness-review", signed: true }, keeper);
    expect(created.body.agenda).toMatchObject({ name: "harness-review", signed: true });
    expect((await call("POST", "/api/agenda/take", { named: "harness-review" }, other)).body.agenda.signed).toBe(true);
    await call("POST", "/api/agenda/take", { named: "plain" }, other);
    expect((await call("POST", "/api/agenda/take", { named: "plain", signed: true }, other)).body.code).toBe("invalid_target");
    expect(() => db.prepare("UPDATE agendas SET signed = 0 WHERE name = 'harness-review'").run()).toThrow(/signed or not from its creation/);
  });

  it("signs every signed-agenda submission of one send with one touch, and leaves the rest unsigned checkpoints", async () => {
    await call("POST", "/api/agenda/take", { named: "harness-review", signed: true }, keeper);
    const first = await add(keeper, "Drop the weekly snapshot?");
    const second = await add(keeper, "Keep the pinned items?");
    const plain = await add(other, "Restart the host?");
    const pending = [...await answer(first, "keep"), ...await answer(second, "dismiss"), ...await answer(plain, "keep")];
    const touches = signer.touches.length;

    const sent = await call("POST", "/api/agenda/submit", { pending });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(signer.touches.length - touches).toBe(1);
    const byItem = new Map(sent.body.submissions.map((submission: any) => [submission.item_id, submission.submission_id]));

    const signed = await Promise.all([first, second].map((item) => verifyReviewSubmission(db, byItem.get(item.id) as string)));
    expect(signed).toMatchObject([
      { state: "signed", statement: { owner: { kind: "agenda_item", item_id: first.id }, answers: [{ value: { verdict: "keep" } }] } },
      { state: "signed", statement: { owner: { kind: "agenda_item", item_id: second.id }, answers: [{ value: { verdict: "dismiss" } }] } },
    ]);
    expect(count("SELECT COUNT(DISTINCT attestation_evidence_id) AS n FROM briefing_submissions WHERE attestation_kind = 'operator_statement'")).toBe(1);
    expect(await verifyReviewSubmission(db, byItem.get(plain.id) as string)).toEqual({ state: "unattested", reason: "checkpoint" });

    expect((await shown(first)).submissions).toMatchObject([{ attestation: { state: "signed" } }]);
    expect((await shown(plain)).submissions).toMatchObject([{ attestation: { state: "unattested" } }]);
    expect(noticeText(KEEPER)).toContain('Item 1, "Drop the weekly snapshot?" (signed):');
    expect(noticeText(OTHER)).toContain('Item 1, "Restart the host?" (unattested):');

    const successor = "6f1e2d3c-0000-4000-8000-00000000000c";
    await call("POST", "/api/agenda/take", { named: "harness-review" }, { provider: "claude", agent_id: successor, session_id: successor });
    expect(noticeText(successor)).toContain("- submission 1 (signed):");
  });

  it("refuses an unsigned submission, and a statement that does not name the submission", async () => {
    await call("POST", "/api/agenda/take", { named: "harness-review", signed: true }, keeper);
    const first = await add(keeper, "Drop the weekly snapshot?");
    const second = await add(keeper, "Keep the pinned items?");
    expect((await call("POST", "/api/agenda/submit", { pending: await answer(first, "keep") })).status).toBe(201);
    const evidence = (db.prepare("SELECT attestation_evidence_id AS id FROM briefing_submissions").get() as { id: string }).id;

    const [round] = await answer(second, "keep");
    const response = db.prepare("SELECT id, directive_instance_id FROM briefing_response_events WHERE round_id = ?").get(round!.round_id) as
      { id: string; directive_instance_id: string };
    const binding = (db.prepare("SELECT id FROM review_document_bindings WHERE round_id = ?").get(round!.round_id) as { id: string }).id;
    const actor = { roundId: round!.round_id, owner: { kind: "agenda_item" as const, item_id: second.id }, actorUserId: operatorId };
    const input = { annotationEventIds: [], answers: [{ directive_instance_id: response.directive_instance_id, response_event_id: response.id }],
      comparisonTargets: [{ document_binding_id: binding, target: null }], supersedesSubmissionId: null };
    const prepared = prepareReviewSubmission(db, actor, input);
    if (!prepared.ok) throw new Error(prepared.reason);
    expect(commitReviewSubmission(db, actor, input, prepared.content, { kind: "operator_statement", evidence_id: evidence,
      decision: { owner: { kind: "agenda_item", item_id: second.id }, outcome: { kind: "submit" } } }, Date.now()))
      .toEqual({ ok: false, reason: "attestation_mismatch" });
    expect(() => commitReviewSubmission(db, actor, input, prepared.content, { kind: "checkpoint" }, Date.now()))
      .toThrow(/accepts only signed submissions/);
  });

  it("sends nothing when the send cannot be signed", async () => {
    await call("POST", "/api/agenda/take", { named: "harness-review", signed: true }, keeper);
    const item = await add(keeper, "Drop the weekly snapshot?");
    const plain = await add(other, "Restart the host?");
    const pending = [...await answer(item, "keep"), ...await answer(plain, "keep")];
    signer.next.push({ result: "cancelled" });
    expect((await call("POST", "/api/agenda/submit", { pending })).body.code).toBe("operator_signature_cancelled");
    signing = null;
    expect((await call("POST", "/api/agenda/submit", { pending })).body.code).toBe("operator_signature_signing_failed");
    expect(count("SELECT COUNT(*) AS n FROM briefing_submissions")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM notifications")).toBe(0);
  });
});
