import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getConversationSearchCache } from "../src/conversations/search-cache.js";
import { setDb, type Db } from "../src/db.js";
import { addOrUpdateCheckout, addProject } from "../src/ledger/project-registry.js";
import { registerConversationRoutes } from "../src/routes/conversations.js";
import { Router } from "../src/server.js";
import { seedCurrentPath } from "./helpers/conversation-path.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";

let tempDir: string;
let db: Db;

interface ConversationFixture {
  id: string;
  source?: "codex" | "claude_code" | "antigravity";
  title?: string;
  startedAt?: string;
  blocks?: number;
  starred?: boolean;
  projectPath?: string | null;
  cwd?: string | null;
  parentId?: string | null;
}

function insertConversation(fixture: ConversationFixture): void {
  db.prepare(`INSERT INTO conversations
    (id, source, source_hash, source_mtime, title, started_at, session_id,
     block_count, starred, project_path, cwd, parent_conversation_id, created_at, updated_at)
    VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      fixture.id,
      fixture.source ?? "codex",
      `hash-${fixture.id}`,
      fixture.title ?? fixture.id,
      fixture.startedAt ?? "2026-08-18T12:00:00Z",
      `session-${fixture.id}`,
      fixture.blocks ?? 1,
      fixture.starred ? 1 : 0,
      fixture.projectPath ?? null,
      fixture.cwd ?? null,
      fixture.parentId ?? null,
      fixture.startedAt ?? "2026-08-18T12:00:00Z",
      fixture.startedAt ?? "2026-08-18T12:00:00Z",
    );
  seedCurrentPath(db, fixture.id, `/tmp/${fixture.id}`);
}

function groupsOf(response: { body: unknown }) {
  return (response.body as {
    groups: Array<{
      key: string;
      kind: "pinned" | "project" | "field" | "chats";
      label: string;
      project_id?: string;
      project_key?: string;
      total: number;
      conversations: Array<{
        id: string;
        canonical_project_id: string | null;
        canonical_project_key: string | null;
        [key: string]: unknown;
      }>;
      next_cursor: string | null;
    }>;
    limit: number;
  }).groups;
}

function registerProject(key: string, label: string, root: string) {
  const project = addProject(db, { project_key: key, display_name: label });
  addOrUpdateCheckout(db, project.id, { root });
  return project;
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-conversation-sidebar-"));
  process.env.MANDIBLE_CONVERSATION_CACHE_DB = path.join(tempDir, "search.db");
  db = migratedMemoryDb();
  setDb(db);
});

afterEach(() => {
  getConversationSearchCache(db).close();
  db.close();
  delete process.env.MANDIBLE_CONVERSATION_CACHE_DB;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("conversation sidebar projection", () => {

  it("never lists a Claude subagent transcript as a top-level chat, whatever its path, and pages without it", async () => {
    for (const id of ["main-a", "main-b", "legacy-agent", "nested-agent"]) {
      insertConversation({ id, source: "claude_code", startedAt: `2026-08-18T12:0${id.length % 10}:00Z` });
    }
    // A legacy sibling `agent-<id>.jsonl` and a nested `subagents/agent-<id>.jsonl`, neither linked to its parent yet.
    db.prepare("UPDATE conversations SET agent_id = 'legacy' WHERE id = 'legacy-agent'").run();
    db.prepare("UPDATE conversations SET agent_id = 'nested' WHERE id = 'nested-agent'").run();
    seedCurrentPath(db, "legacy-agent", "/home/.claude/projects/p/agent-legacy.jsonl");
    seedCurrentPath(db, "nested-agent", "/home/.claude/projects/p/session/subagents/agent-nested.jsonl");

    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const sidebar = async (query: string) => groupsOf(await router.invoke({ method: "GET", url: `/api/conversations/sidebar?exclude_subagents=true&${query}` }));
    const [chats] = (await sidebar("limit=1")).filter((group) => group.kind === "chats");
    expect(chats.total).toBe(2);
    const seen = [...chats.conversations.map((row) => row.id)];
    let cursor = chats.next_cursor;
    while (cursor) {
      const [page] = (await sidebar(`limit=1&group_key=${encodeURIComponent(chats.key)}&cursor=${encodeURIComponent(cursor)}`))
        .filter((group) => group.key === chats.key);
      seen.push(...page.conversations.map((row) => row.id));
      cursor = page.next_cursor;
    }
    expect(seen.sort()).toEqual(["main-a", "main-b"]);
    const list = await router.invoke({ method: "GET", url: "/api/conversations?exclude_subagents=true" });
    expect((list.body as { conversations: Array<{ id: string }> }).conversations.map((row) => row.id).sort()).toEqual(["main-a", "main-b"]);
  });

  it("fails closed when equally specific stored roots resolve to different projects", async () => {
    registerProject("alpha", "Alpha", "/workspace/alpha");
    registerProject("beta", "Beta", "/workspace/beta");
    insertConversation({
      id: "ambiguous",
      cwd: "/workspace/alpha/package",
      projectPath: "/workspace/beta/package",
    });

    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const groups = groupsOf(await router.invoke({
      method: "GET",
      url: "/api/conversations/sidebar",
    }));

    expect(groups.find((group) => group.kind === "project")).toBeUndefined();
    expect(groups.find((group) => group.kind === "chats")?.conversations).toEqual([
      expect.objectContaining({
        id: "ambiguous",
        canonical_project_id: null,
        canonical_project_key: null,
      }),
    ]);
  });

  it("uses path boundaries and the most-specific registered checkout root", async () => {
    registerProject("parent", "Parent", "/workspace/repo");
    const nested = registerProject("nested", "Nested", "/workspace/repo/packages/nested");
    insertConversation({ id: "nested-row", cwd: "/workspace/repo/packages/nested/src" });
    insertConversation({ id: "prefix-only", cwd: "/workspace/repository" });

    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const groups = groupsOf(await router.invoke({
      method: "GET",
      url: "/api/conversations/sidebar",
    }));

    expect(groups.filter((group) => group.kind === "project")).toHaveLength(1);
    expect(groups.find((group) => group.kind === "project")?.conversations).toEqual([
      expect.objectContaining({
        id: "nested-row",
        canonical_project_id: nested.id,
        canonical_project_key: "nested",
      }),
    ]);
    expect(groups.find((group) => group.kind === "chats")?.conversations).toEqual([
      expect.objectContaining({ id: "prefix-only", canonical_project_id: null }),
    ]);
  });

  it("puts every non-pinned row in Chats and pages Pinned and Chats independently", async () => {
    insertConversation({ id: "pinned-01", cwd: "/Users/me/Main/repo-a" });
    insertConversation({ id: "pinned-02", projectPath: "-Users-me-Main-repo-a" });
    insertConversation({ id: "pinned-03" });
    insertConversation({ id: "repo-03", cwd: "/Users/me/Main/repo-a/packages/three" });
    insertConversation({ id: "repo-01", projectPath: "-Users-me-Main-repo-a" });
    insertConversation({ id: "repo-02", projectPath: "/Users/me/Main/repo-a/two" });
    insertConversation({ id: "fallback", projectPath: "/opt/Fallback" });
    insertConversation({ id: "chat-null" });
    insertConversation({
      id: "chat-archive",
      cwd: "/Users/me/Documents/Codex/2026-08-18/archive.jsonl",
    });
    db.exec("DROP TABLE work_repos");

    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const pins = "pinned_ids=pinned-01,pinned-02,pinned-03";
    const initial = await router.invoke({ method: "GET", url: `/api/conversations/sidebar?limit=2&${pins}` });

    expect(initial.status).toBe(200);
    expect((initial.body as { limit: number }).limit).toBe(2);
    const groups = groupsOf(initial);
    expect(groups.map((group) => [group.kind, group.label, group.total])).toEqual([
      ["pinned", "Pinned", 3],
      ["chats", "Chats", 6],
    ]);
    expect(groups.some((group) => (group.kind as string) === "project")).toBe(false);
    expect(groups.filter((group) => group.kind !== "pinned").every((group) => group.conversations.length <= 2)).toBe(true);
    const chatsGroup = groups.find((group) => group.kind === "chats")!;
    const pinnedGroup = groups.find((group) => group.kind === "pinned")!;
    expect(chatsGroup.conversations.map((row) => row.id)).toEqual(["chat-archive", "chat-null"]);
    expect(chatsGroup.conversations).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "chat-archive", cwd: "/Users/me/Documents/Codex/2026-08-18/archive.jsonl" }),
    ]));
    expect(chatsGroup.next_cursor).toEqual(expect.any(String));
    expect(pinnedGroup.next_cursor).toBeNull();
    expect(pinnedGroup.conversations).toHaveLength(3);

    const chatsFollow = await router.invoke({
      method: "GET",
      url: `/api/conversations/sidebar?limit=2&${pins}&group_key=rest&cursor=${encodeURIComponent(chatsGroup.next_cursor!)}`,
    });
    expect(groupsOf(chatsFollow)).toEqual([
      expect.objectContaining({
        key: "rest",
        total: 6,
        conversations: [
          expect.objectContaining({ id: "fallback", project_path: "/opt/Fallback" }),
          expect.objectContaining({ id: "repo-01", project_path: "-Users-me-Main-repo-a" }),
        ],
      }),
    ]);

    const pinnedStillInitial = await router.invoke({
      method: "GET",
      url: `/api/conversations/sidebar?limit=2&${pins}&group_key=pinned`,
    });
    expect(groupsOf(pinnedStillInitial)[0].conversations.map((row) => row.id))
      .toEqual(pinnedGroup.conversations.map((row) => row.id));

    const chatsStillInitial = await router.invoke({
      method: "GET",
      url: `/api/conversations/sidebar?limit=2&${pins}&group_key=rest`,
    });
    expect(groupsOf(chatsStillInitial)[0].conversations.map((row) => row.id))
      .toEqual(chatsGroup.conversations.map((row) => row.id));
  });

  it("loads chats placed in categories unpaged with the pinned ones, whatever page their group is on", async () => {
    insertConversation({ id: "pinned-01" });
    for (const id of ["chat-01", "chat-02", "chat-03", "chat-04"]) insertConversation({ id });
    db.exec("DROP TABLE work_repos");
    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const response = await router.invoke({ method: "GET", url: "/api/conversations/sidebar?limit=1&pinned_ids=pinned-01&placed_ids=chat-04,chat-01" });
    const groups = groupsOf(response);
    expect(groups.map((group) => [group.kind, group.total])).toEqual([["pinned", 3], ["chats", 2]]);
    expect(groups[0].conversations.map((row) => row.id).sort()).toEqual(["chat-01", "chat-04", "pinned-01"]);
  });

  it("continues the selected total order across date and block-count ties", async () => {
    insertConversation({
      id: "date-a",
      title: "Zulu title",
      startedAt: "2026-08-18T12:00:00Z",
      blocks: 2,
      cwd: "/Users/me/Main/repo-a",
    });
    insertConversation({
      id: "date-b",
      title: "Alpha title",
      startedAt: "2026-08-18T12:00:00Z",
      blocks: 2,
      cwd: "/Users/me/Main/repo-a",
    });
    insertConversation({
      id: "older-high",
      startedAt: "2026-08-18T11:00:00Z",
      blocks: 5,
      cwd: "/Users/me/Main/repo-a",
    });
    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());

    const initialDate = groupsOf(await router.invoke({
      method: "GET",
      url: "/api/conversations/sidebar?limit=1",
    }))[0];
    const nextDate = groupsOf(await router.invoke({
      method: "GET",
      url: `/api/conversations/sidebar?limit=1&group_key=${encodeURIComponent(initialDate.key)}&cursor=${encodeURIComponent(initialDate.next_cursor!)}`,
    }))[0];
    expect([...initialDate.conversations, ...nextDate.conversations].map((row) => row.id))
      .toEqual(["date-a", "date-b"]);

    const initialBlocks = groupsOf(await router.invoke({
      method: "GET",
      url: "/api/conversations/sidebar?limit=2&sort=block_count:desc",
    }))[0];
    const nextBlocks = groupsOf(await router.invoke({
      method: "GET",
      url: `/api/conversations/sidebar?limit=2&sort=block_count:desc&group_key=${encodeURIComponent(initialBlocks.key)}&cursor=${encodeURIComponent(initialBlocks.next_cursor!)}`,
    }))[0];
    expect([...initialBlocks.conversations, ...nextBlocks.conversations].map((row) => row.id))
      .toEqual(["older-high", "date-a", "date-b"]);
  });

  it("pages a group in its own order while the other groups keep the view's", async () => {
    const alpha = registerProject("alpha", "Alpha", "/workspace/alpha");
    const hours = [9, 3, 7, 1, 5];
    hours.forEach((hour, index) => insertConversation({
      id: `alpha-${index}`,
      startedAt: `2026-08-18T0${hour}:00:00Z`,
      cwd: "/workspace/alpha",
    }));
    for (const hour of [2, 8, 4]) insertConversation({ id: `loose-${hour}`, startedAt: `2026-08-18T0${hour}:00:00Z` });
    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const alphaKey = `project:${alpha.id}`;
    const groupSorts = `group_sorts=${encodeURIComponent(JSON.stringify({ [alphaKey]: "started_at:asc" }))}`;
    const ids = (group: { conversations: Array<{ id: string }> }) => group.conversations.map((row) => row.id);

    const initial = groupsOf(await router.invoke({ method: "GET", url: `/api/conversations/sidebar?limit=2&${groupSorts}` }));
    const alphaGroup = initial.find((group) => group.key === alphaKey)!;
    const rest = initial.find((group) => group.kind === "chats")!;
    expect(ids(alphaGroup)).toEqual(["alpha-3", "alpha-1"]);
    expect(ids(rest)).toEqual(["loose-8", "loose-4"]);

    const loaded = [...ids(alphaGroup)];
    let cursor = alphaGroup.next_cursor;
    while (cursor) {
      const page = groupsOf(await router.invoke({
        method: "GET",
        url: `/api/conversations/sidebar?limit=2&${groupSorts}&group_key=${encodeURIComponent(alphaKey)}&cursor=${encodeURIComponent(cursor)}`,
      }))[0];
      loaded.push(...ids(page));
      cursor = page.next_cursor;
    }
    expect(loaded).toEqual(["alpha-3", "alpha-1", "alpha-4", "alpha-2", "alpha-0"]);

    expect(await router.invoke({
      method: "GET",
      url: `/api/conversations/sidebar?limit=2&group_key=${encodeURIComponent(alphaKey)}&cursor=${encodeURIComponent(alphaGroup.next_cursor!)}`,
    })).toMatchObject({ status: 400 });
    expect(await router.invoke({ method: "GET", url: "/api/conversations/sidebar?sort=title:asc" })).toMatchObject({ status: 400 });
  });

  it("pins only the rows the client names: a star is metadata", async () => {
    insertConversation({ id: "starred", starred: true });
    insertConversation({ id: "pinned" });
    db.exec("DROP TABLE work_repos");
    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const groups = groupsOf(await router.invoke({ method: "GET", url: "/api/conversations/sidebar?limit=10&pinned_ids=pinned" }));
    expect(groups.map((group) => [group.kind, group.conversations.map((row) => row.id)]))
      .toEqual([["pinned", ["pinned"]], ["chats", ["starred"]]]);
  });
  it("rejects cursors that are missing a group or reused with different filters", async () => {
    insertConversation({ id: "chat-1" });
    insertConversation({ id: "chat-2" });
    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const initial = await router.invoke({ method: "GET", url: "/api/conversations/sidebar?limit=1" });
    const cursor = groupsOf(initial)[0].next_cursor!;

    expect(router.resolveFileRpcPolicy("GET", "/api/conversations/sidebar")).toBe(true);
    expect((await router.invoke({
      method: "GET",
      url: "/api/conversations/sidebar?limit=999",
    })).body).toMatchObject({ limit: 100 });

    expect(await router.invoke({
      method: "GET",
      url: `/api/conversations/sidebar?cursor=${encodeURIComponent(cursor)}`,
    })).toMatchObject({ status: 400 });
    expect(await router.invoke({
      method: "GET",
      url: `/api/conversations/sidebar?limit=1&group_key=rest&source=codex&cursor=${encodeURIComponent(cursor)}`,
    })).toMatchObject({ status: 400 });
    expect(await router.invoke({
      method: "GET",
      url: `/api/conversations/sidebar?limit=1&pinned_ids=other&group_key=rest&cursor=${encodeURIComponent(cursor)}`,
    })).toMatchObject({ status: 400 });
  });

  it("groups by provider or not at all when asked, and rejects other groupings", async () => {
    registerProject("alpha", "Alpha", "/workspace/alpha");
    insertConversation({ id: "codex-in-alpha", source: "codex", cwd: "/workspace/alpha" });
    insertConversation({ id: "claude-elsewhere", source: "claude_code", cwd: "/elsewhere" });
    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const ids = (groups: Array<{ conversations: Array<{ id: string }> }>) => groups.map((group) => group.conversations.map((row) => row.id));

    const bySource = groupsOf(await router.invoke({ method: "GET", url: "/api/conversations/sidebar?group_by=source" }));
    expect(bySource.map((group) => [group.kind, group.label])).toEqual([["field", "claude_code"], ["field", "codex"]]);
    expect(ids(bySource)).toEqual([["claude-elsewhere"], ["codex-in-alpha"]]);

    const flat = groupsOf(await router.invoke({ method: "GET", url: "/api/conversations/sidebar?group_by=none" }));
    expect(flat.map((group) => group.kind)).toEqual(["chats"]);
    expect(ids(flat)[0].sort()).toEqual(["claude-elsewhere", "codex-in-alpha"]);

    expect(await router.invoke({ method: "GET", url: "/api/conversations/sidebar?group_by=title" }))
      .toMatchObject({ status: 400 });
  });

  it("groups a chat under each of its tags and filters by any of the named tags", async () => {
    insertConversation({ id: "both", startedAt: "2026-08-18T12:00:03Z" });
    insertConversation({ id: "ui-only", startedAt: "2026-08-18T12:00:02Z" });
    insertConversation({ id: "untagged", startedAt: "2026-08-18T12:00:01Z" });
    const tag = db.prepare("INSERT INTO entity_tags (entity_kind, entity_id, tag, source, created_at) VALUES ('conversation', ?, ?, 'test', 1)");
    tag.run("both", "ui");
    tag.run("both", "timeline");
    tag.run("ui-only", "ui");
    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const sections = (url: string) => router.invoke({ method: "GET", url }).then(groupsOf)
      .then((groups) => groups.map((group) => [group.key, group.total, group.conversations.map((row) => row.id)]));

    expect(await sections("/api/conversations/sidebar?group_by=tag")).toEqual([
      ["field:tag:timeline", 1, ["both"]],
      ["field:tag:ui", 2, ["both", "ui-only"]],
      ["rest", 1, ["untagged"]],
    ]);
    expect(await sections("/api/conversations/sidebar?group_by=none&tag=timeline,missing")).toEqual([["rest", 1, ["both"]]]);
  });
});

it("returns every matching pin in saved order beyond the normal page cap", async () => {
    const ids = Array.from({ length: 600 }, (_, index) => `pin-${String(index).padStart(60, '0')}`);
    for (const id of ids) insertConversation({ id, title: 'matching pin' });
    insertConversation({ id: 'filtered-pin', title: 'other title' });
    const order = [...ids].reverse();
    const router = new Router();
    registerConversationRoutes(router, inlineLedgerReader());
    const first = groupsOf(await router.invoke({ method: 'GET',
      url: `/api/conversations/sidebar?limit=1&search=matching&pinned_ids=${['filtered-pin', ...order].join(',')}`,
    })).find(group => group.kind === 'pinned')!;
    expect(first.conversations.map(row => row.id)).toEqual(order);
    expect(first.total).toBe(600);
    expect(first.next_cursor).toBeNull();
    expect((await router.invoke({ method: 'GET', url: '/api/conversations/sidebar?group_key=pinned&cursor=stale' })).status).toBe(400);
  });
