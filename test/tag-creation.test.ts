import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DOMAIN_EVENTS, MANAGED_REMINDER_SCHEMA } from "../src/contracts.js";
import { setDb, type Db } from "../src/db.js";
import { addProject } from "../src/ledger/project-registry.js";
import { registerManagedReminderRoutes } from "../src/routes/reminders.js";
import { registerSpacesRoutes } from "../src/routes/spaces.js";
import type { Router } from "../src/server.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { registerRequestRoutes } from "../src/routes/request.js";
import { isTaggableKind } from "../src/tags/tag.js";
import { addCredential, getOperator } from "../src/users/store.js";
import { createMigratedDb, createQueue } from "./helpers/request-queue-fixtures.js";
import { setupOperator } from "../src/users/store.js";
import { authenticatedTestRouter } from "./helpers/authenticated-router.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

type GrammarNode = { kind: string; names?: string[]; items?: GrammarNode[]; item?: GrammarNode };

const registry = createRequire(import.meta.url)(path.resolve(import.meta.dirname, "../cli/command-syntax.json")) as {
  commands: Record<string, { grammar: GrammarNode }>;
  taggable: Record<string, { creates?: string; lists?: string }>;
};

/** Whether `node` accepts `--tag`, and whether it accepts it more than once. */
function tagOption(node: GrammarNode, repeated = false): { present: boolean; repeatable: boolean } {
  if (node.kind === "option" && node.names?.includes("--tag")) return { present: true, repeatable: repeated };
  for (const child of [...node.items ?? [], ...node.item ? [node.item] : []]) {
    const found = tagOption(child, repeated || node.kind === "repeat");
    if (found.present) return found;
  }
  return { present: false, repeatable: false };
}

describe("taggable command marking", () => {
  it("gives every command that creates a taggable kind a repeatable --tag, and every list command a --tag filter", () => {
    for (const [key, mark] of Object.entries(registry.taggable)) {
      const roles = Object.entries(mark);
      expect(roles, key).toHaveLength(1);
      const [role, kind] = roles[0]!;
      expect(["creates", "lists"], key).toContain(role);
      expect(isTaggableKind(kind!), `${key} marks ${kind}`).toBe(true);
      const command = registry.commands[key];
      expect(command, `${key} is a command`).toBeDefined();
      const option = tagOption(command!.grammar);
      expect(option.present, `${key} takes --tag`).toBe(true);
      if (role === "creates") expect(option.repeatable, `${key} repeats --tag`).toBe(true);
    }
  });
});

describe("tags at creation", () => {
  let db: Db;
  let router: Router;

  beforeEach(() => {
    db = migratedMemoryDb();
    setDb(db);
    addProject(db, { project_key: "tags", display_name: "Tags" });
    router = authenticatedTestRouter(setupOperator(db, { display_name: "Operator" }));
    registerSpacesRoutes(router);
    registerManagedReminderRoutes(router, db);
  });

  afterEach(() => db.close());

  const invoke = (method: string, url: string, body?: unknown) =>
    router.invoke({ method, url, ...(body === undefined ? {} : { body }) }) as Promise<{ status: number; body: any }>;

  it("tags a space in the write that creates it, and lists by tag", async () => {
    const created = await invoke("POST", "/api/spaces", { title: "Tagged", tags: ["Timeline", "security"] });
    expect(created.status).toBe(201);
    expect(created.body.space.tags).toEqual(["security", "timeline"]);
    expect(created.body.tag_writes.map((write: { tag: string; new_tag: boolean }) => [write.tag, write.new_tag]))
      .toEqual([["timeline", true], ["security", true]]);
    await invoke("POST", "/api/spaces", { title: "Untagged" });

    const filtered = await invoke("GET", "/api/spaces?tag=TIMELINE");
    expect(filtered.body.spaces.map((space: { title: string }) => space.title)).toEqual(["Tagged"]);
    const detail = await invoke("GET", `/api/spaces/${created.body.space.id}`);
    expect(detail.body.space).toMatchObject({ tags: ["security", "timeline"], inherited_tags: [] });
  });

  it("refuses the whole creation when one tag is invalid", async () => {
    const refused = await invoke("POST", "/api/reminders", {
      schema: MANAGED_REMINDER_SCHEMA,
      idempotency_key: "tagged",
      project: "tags",
      message: "check",
      predicate: { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
      tags: ["timeline", "bug"],
    });
    expect(refused.status).toBe(400);
    expect((await invoke("GET", "/api/reminders")).body.reminders).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM entity_tags").get()).toEqual({ n: 0 });
  });
});

describe("request tags at submission", () => {
  it("writes a request's tags in the transaction that inserts it", async () => {
    const db = createMigratedDb();
    setDb(db);
    const operator = getOperator(db)!;
    const router = authenticatedTestRouter(operator, { credentialId: addCredential(db, operator.id, { type: "api_token", fingerprint: "request-tags" }).id });
    const tagsWhenAnnounced: string[][] = [];
    const queue = createQueue({ db, backgroundMaintenance: false, broadcast: (event) => {
      if (event.event !== DOMAIN_EVENTS.REQUEST_NEW) return;
      const id = (event.data as { request: { id: string } }).request.id;
      tagsWhenAnnounced.push((db.prepare("SELECT tag FROM entity_tags WHERE entity_kind = 'request' AND entity_id = ? ORDER BY tag")
        .all(id) as Array<{ tag: string }>).map((row) => row.tag));
    } });
    registerRequestRoutes(router, queue, inlineLedgerReader(() => queue.db));
    try {
      const accepted = await router.invoke({ method: "POST", url: "/api/requests", body: {
        type: "config-change", command: "echo fixture", title: "Tagged", commit_message: "Apply the fixture.", tags: ["Timeline", "security"],
      } }) as { status: number; body: { tag_writes: Array<{ tag: string }> } };
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
      expect(accepted.body.tag_writes.map((write) => write.tag)).toEqual(["timeline", "security"]);
      expect(tagsWhenAnnounced).toEqual([["security", "timeline"]]);

      await expect(queue.submit({ type: "config-change", command: "echo fixture", title: "Refused", commit_message: "Refused." }, undefined, () => {
        throw new Error("tag write refused");
      })).rejects.toThrow("tag write refused");
      expect((await queue.listActive()).map((request) => request.title)).toEqual(["Tagged"]);
    } finally {
      await queue.dispose();
    }
  });
});
