import fs from "node:fs";
import path from "node:path";
import { insertRawLedgerIssue, insertRawLedgerProject, migratedMemoryDb } from './helpers/ledger-fixtures.js';
import { testRuntimeRoot } from "./helpers/runtime-isolation.js";
import { seedCurrentPath } from "./helpers/conversation-path.js";
// GET /api/sessions/:id/overview: one overview for any session alias of any
// provider, with or without a process attachment, children from lineage.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { linkIngestedConversation } from "../src/conversation-lineage.js";
import { setDb, type Db } from "../src/db.js";
import { ClaudeParser } from "../src/parsers/claude.js";
import { CodexParser } from "../src/parsers/codex.js";
import { backfillCodexSpawnTasks, backfillSubagentSpawnTasks } from "../src/conversations/spawn-task-backfill.js";
import { backfillConversationEffort } from "../src/conversations/effort-backfill.js";
import { sessionDisplayName } from "../src/session-name.js";
import { conversationForkOrigin } from "../src/session-summary.js";
import SqliteDatabase from "../src/sqlite.js";
import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { registerOverviewRoutes } from "../src/routes/overview.js";
import { OverviewTurns } from "../src/session-overview/turn-check.js";
import { Router } from "../src/server.js";

let db: Db;
let router: Router;

const PARENT = "01a15eab-2728-7403-920f-781410951a64";
const CHILD = "01a15eab-9999-7403-920f-000000000001";
const SECOND_CHILD = "02b26fbc-0000-7403-920f-000000000002";
const GRANDCHILD = "03c37acd-0000-7403-920f-000000000003";
const CLAUDE_SESSION = "4be0c2a1-6b44-4a43-9d2e-0d6f1c9a7e21";
const SUBAGENT = "a1b2c3d4e5f6a7b8c";

beforeEach(() => {
  db = migratedMemoryDb();
  setDb(db);
  router = new Router();
  registerOverviewRoutes(router, db, inlineLedgerReader(() => db), "http://localhost", new OverviewTurns(), async () => undefined);
});

afterEach(() => {
  db.close();
});

function conversation(input: {
  id: string;
  session_id: string;
  source?: string;
  parent?: { row: string; session_id: string } | null;
  agent_id?: string | null;
  started_at?: string;
  model?: string | null;
  forked_from?: string;
}): void {
  db.prepare(`
    INSERT INTO conversations (id, source, source_hash, source_mtime, title, started_at, session_id,
                               parent_conversation_id, parent_source, parent_session_id, is_sidechain, agent_id, model,
                               forked_from_session_id)
    VALUES (?, ?, 'hash', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.id,
    input.source ?? "codex",
    `title ${input.id}`,
    input.started_at ?? "2026-10-01T10:00:00Z",
    input.session_id,
    input.parent?.row ?? null,
    input.parent ? input.source ?? "codex" : null,
    input.parent?.session_id ?? null,
    input.agent_id && input.parent?.session_id === input.session_id ? 1 : 0,
    input.agent_id ?? null,
    input.model ?? null,
    input.forked_from ?? null,
  );
}

async function overview(ref: string): Promise<{ status: number; body: any }> {
  const result = await router.invoke({ method: "GET", url: `/api/sessions/${ref}/overview` });
  return { status: result.status, body: result.body };
}

describe("GET /api/sessions/:id/overview", () => {
  it("lists a Codex thread's descendants, with no process row", async () => {
    conversation({ id: "p-row", session_id: PARENT });
    conversation({ id: "c-row", session_id: CHILD, parent: { row: "p-row", session_id: PARENT } });
    conversation({ id: "c2-row", session_id: SECOND_CHILD, parent: { row: "p-row", session_id: PARENT } });
    conversation({ id: "g-row", session_id: GRANDCHILD, parent: { row: "c-row", session_id: CHILD } });
    const { status, body } = await overview(PARENT);

    expect(status).toBe(200);
    expect(body.session).toMatchObject({ id: `agent:codex:${PARENT}`, provider: "codex", process: null });
    expect(body.children.items.map((child: any) => [child.id, child.parent_id, child.depth])).toEqual([
      [`agent:codex:${CHILD}`, `agent:codex:${PARENT}`, 1],
      [`agent:codex:${SECOND_CHILD}`, `agent:codex:${PARENT}`, 1],
      [`agent:codex:${GRANDCHILD}`, `agent:codex:${CHILD}`, 2],
    ]);
    for (const child of body.children.items) expect(["live", "stopped", "unknown"]).toContain(child.liveness);
    expect(JSON.stringify(body)).not.toContain("available");
  });

  it("orders each parent's agents live first, then most recently active, at every depth", async () => {
    const SECOND_GRANDCHILD = "04d48bde-0000-7403-920f-000000000004";
    const THIRD_GRANDCHILD = "05e59cef-0000-7403-920f-000000000005";
    const process = (thread: string, status: string, lastActive: string) =>
      db.prepare("INSERT INTO sessions (id, app, status, conversation_id, last_active) VALUES (?, 'codex', ?, ?, ?)")
        .run(`wrap-${thread}`, status, thread, lastActive);
    conversation({ id: "p-row", session_id: PARENT });
    conversation({ id: "c-row", session_id: CHILD, parent: { row: "p-row", session_id: PARENT }, started_at: "2026-10-01T10:01:00Z" });
    conversation({ id: "c2-row", session_id: SECOND_CHILD, parent: { row: "p-row", session_id: PARENT }, started_at: "2026-10-01T10:02:00Z" });
    conversation({ id: "g-row", session_id: GRANDCHILD, parent: { row: "c2-row", session_id: SECOND_CHILD }, started_at: "2026-10-01T10:03:00Z" });
    conversation({ id: "g2-row", session_id: SECOND_GRANDCHILD, parent: { row: "c2-row", session_id: SECOND_CHILD }, started_at: "2026-10-01T10:04:00Z" });
    conversation({ id: "g3-row", session_id: THIRD_GRANDCHILD, parent: { row: "c2-row", session_id: SECOND_CHILD }, started_at: "2026-10-01T10:05:00Z" });
    process(CHILD, "ended", "2026-10-01T11:00:00Z");
    process(SECOND_CHILD, "active", "2026-10-01T12:00:00Z");
    process(GRANDCHILD, "active", "2026-10-01T13:00:00Z");
    process(SECOND_GRANDCHILD, "ended", "2026-10-01T14:00:00Z");
    process(THIRD_GRANDCHILD, "active", "2026-10-01T15:00:00Z");

    const { body } = await overview(PARENT);
    expect(body.children.items.map((child: any) => [child.id, child.liveness === "live"])).toEqual([
      [`agent:codex:${SECOND_CHILD}`, true],
      [`agent:codex:${CHILD}`, false],
      [`agent:codex:${THIRD_GRANDCHILD}`, true],
      [`agent:codex:${GRANDCHILD}`, true],
      [`agent:codex:${SECOND_GRANDCHILD}`, false],
    ]);
  });

  it("serves a wrap-registered Claude session with its process and subagents, each subagent its own overview", async () => {
    db.prepare("INSERT INTO sessions (id, app, status, pid, conversation_id) VALUES ('wrap-1', 'claude', 'active', 4242, ?)")
      .run(CLAUDE_SESSION);
    conversation({ id: "main-row", session_id: CLAUDE_SESSION, source: "claude_code" });
    conversation({
      id: "sub-row",
      session_id: CLAUDE_SESSION,
      source: "claude_code",
      agent_id: SUBAGENT,
      parent: { row: "main-row", session_id: CLAUDE_SESSION },
    });

    const parent = await overview("wrap-1");
    expect(parent.body.session).toMatchObject({
      id: `agent:claude:${CLAUDE_SESSION}:${CLAUDE_SESSION}`,
      provider: "claude",
      liveness: "live",
      conversation_id: "main-row",
      process: { id: "wrap-1", pid: 4242 },
    });
    expect(parent.body.children.items).toMatchObject([{ id: `agent:claude:${CLAUDE_SESSION}:${SUBAGENT}`, provider: "claude", depth: 1 }]);
    expect(parent.body).not.toHaveProperty("conversations");

    const child = await overview(SUBAGENT);
    expect(child.status).toBe(200);
    expect(child.body.session).toMatchObject({ id: `agent:claude:${CLAUDE_SESSION}:${SUBAGENT}`, conversation_id: "sub-row", process: null });
    expect(child.body.children.items).toEqual([]);
  });

  it("lists a session's forks apart from the agents it spawned, and links each fork to its origin", async () => {
    const CLAUDE_FORK = "5cf1d3b2-7c55-4b54-8e3f-1e7a2dab8f32";
    conversation({ id: "main-row", session_id: CLAUDE_SESSION, source: "claude_code" });
    conversation({ id: "sub-row", session_id: CLAUDE_SESSION, source: "claude_code", agent_id: SUBAGENT,
      parent: { row: "main-row", session_id: CLAUDE_SESSION } });
    conversation({ id: "fork-row", session_id: CLAUDE_FORK, source: "claude_code", forked_from: CLAUDE_SESSION,
      started_at: "2026-10-02T10:00:00Z" });
    conversation({ id: "p-row", session_id: PARENT });
    conversation({ id: "c-row", session_id: CHILD, parent: { row: "p-row", session_id: PARENT }, forked_from: PARENT });
    conversation({ id: "codex-fork", session_id: SECOND_CHILD, forked_from: PARENT });

    const claude = await overview(CLAUDE_SESSION);
    expect(claude.body.children.items.map((child: any) => child.conversation_id)).toEqual(["sub-row"]);
    expect(claude.body.forks.items).toEqual([
      { id: "fork-row", title: "title fork-row", started_at: "2026-10-02T10:00:00Z", provider: "claude" },
    ]);
    const codex = await overview(PARENT);
    expect(codex.body.children.items.map((child: any) => child.conversation_id)).toEqual(["c-row"]);
    expect(codex.body.forks.items.map((fork: any) => fork.id)).toEqual(["codex-fork"]);
    expect((await overview(CLAUDE_FORK)).body.forks.items).toEqual([]);
    expect((await overview(SUBAGENT)).body.forks.items).toEqual([]);

    expect(conversationForkOrigin(db, "fork-row")).toEqual({ id: "main-row", title: "title main-row" });
    expect(conversationForkOrigin(db, "codex-fork")).toEqual({ id: "p-row", title: "title p-row" });
    expect(conversationForkOrigin(db, "main-row")).toBeNull();
  });

  it("lists each issue the family held a work unit for once, issues being worked first, then by recency", async () => {
    conversation({ id: "p-row", session_id: PARENT });
    conversation({ id: "c-row", session_id: CHILD, parent: { row: "p-row", session_id: PARENT } });
    conversation({ id: "g-row", session_id: GRANDCHILD, parent: { row: "c-row", session_id: CHILD } });
    const project = insertRawLedgerProject(db, { name: "mandible" });
    for (const id of ["bbbbbbb1", "ccccccc1", "ddddddd1", "eeeeeee1"]) insertRawLedgerIssue(db, { id, projectId: project });
    const unit = db.prepare(`INSERT INTO work_units (id, issue_id, ledger_issue_id, repo_id, branch, kind, state, worker_provider_session_id, created_at)
      VALUES (?, ?, ?, 'mandible', ?, 'feature', ?, ?, ?)`);
    unit.run("wu-grandchild", "ccccccc", "ccccccc1", "feature/c", "committed", GRANDCHILD, 2000);
    unit.run("wu-old", "ddddddd", "ddddddd1", "feature/d-old", "abandoned", PARENT, 800);
    unit.run("wu-child", "ddddddd", "ddddddd1", "feature/d", "open", CHILD, 900);
    unit.run("wu-stranger", "bbbbbbb", "bbbbbbb1", "feature/b", "open", "unrelated-session", 4000);
    unit.run("wu-handed", "eeeeeee", "eeeeeee1", "feature/e", "resolved", "unrelated-session", 3000);
    db.prepare(`INSERT INTO responsibility_events (id, entity_kind, entity_id, prior_session_id, new_session_id, generation, reason, occurred_at)
      VALUES ('handoff', 'work_unit', 'wu-handed', ?, 'unrelated-session', 2, 'Handoff', 3100)`).run(`agent:codex:${PARENT}`);

    const { body } = await overview(PARENT);

    expect(body.issues.items.map((issue: any) => issue.issue_id)).toEqual(["ccccccc1", "ddddddd1", "eeeeeee1"]);
    const [reached, worked] = body.issues.items;
    expect(reached).toMatchObject({ short_id: "ccccccc", claimed: true });
    expect(reached.work_units).toEqual([
      { id: "wu-grandchild", repo_id: "mandible", branch: "feature/c", kind: "feature", state: "committed", created_at: 2000 },
    ]);
    expect(worked.work_units.map((unit: any) => [unit.id, unit.state])).toEqual([["wu-child", "open"], ["wu-old", "abandoned"]]);
  });

  it.each(["ingestion", "backfill"] as const)("gives each Claude subagent its spawn description and model, recorded by %s", async (path_) => {
    const project = path.join(testRuntimeRoot, "home", ".claude/projects", `overview-${path_}`);
    const main = path.join(project, `${CLAUDE_SESSION}.jsonl`);
    const nested = path.join(project, CLAUDE_SESSION, "subagents", "agent-c0c0c0c0c0c0c0c0c.jsonl");
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    const at = (second: number) => `2026-10-01T10:00:0${second}Z`;
    const jsonl = (records: unknown[]) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    fs.writeFileSync(main, jsonl([
      { uuid: "u1", type: "user", timestamp: at(0), sessionId: CLAUDE_SESSION, message: { role: "user", content: "Start" } },
      { uuid: "a1", parentUuid: "u1", type: "assistant", timestamp: at(1), sessionId: CLAUDE_SESSION, message: { id: "m1", role: "assistant",
        stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_1", name: "Agent",
          input: { description: "Survey the parsers", prompt: "I am your parent. Read every parser and report." } }] } },
      { uuid: "r1", parentUuid: "a1", type: "user", timestamp: at(2), sessionId: CLAUDE_SESSION,
        toolUseResult: { agentId: SUBAGENT, description: "Survey the parsers", status: "async_launched" },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Launched" }] } },
    ]));
    fs.writeFileSync(nested, jsonl([{ uuid: "n1", type: "user", timestamp: at(3), sessionId: CLAUDE_SESSION, isSidechain: true,
      agentId: "c0c0c0c0c0c0c0c0c", message: { role: "user", content: "I am your parent. Check one parser." } }]));
    fs.writeFileSync(nested.replace(/\.jsonl$/, ".meta.json"), JSON.stringify({ agentType: "worker", description: "Check one parser" }));
    conversation({ id: "main-row", session_id: CLAUDE_SESSION, source: "claude_code" });
    seedCurrentPath(db, "main-row", main);
    conversation({ id: "sub-row", session_id: CLAUDE_SESSION, source: "claude_code", agent_id: SUBAGENT, model: "claude-sonnet-5-5",
      parent: { row: "main-row", session_id: CLAUDE_SESSION } });
    conversation({ id: "nested-row", session_id: CLAUDE_SESSION, source: "claude_code", agent_id: "c0c0c0c0c0c0c0c0c",
      parent: { row: "main-row", session_id: CLAUDE_SESSION }, started_at: "2026-10-01T10:00:03Z" });
    seedCurrentPath(db, "nested-row", nested);
    conversation({ id: "quiet-row", session_id: CLAUDE_SESSION, source: "claude_code", agent_id: "b0b0b0b0b0b0b0b0b",
      parent: { row: "main-row", session_id: CLAUDE_SESSION }, started_at: "2026-10-01T10:00:05Z" });
    if (path_ === "ingestion") {
      for (const [id, file] of [["main-row", main], ["nested-row", nested]]) {
        const parsed = await new ClaudeParser().parse(file);
        if (!parsed) throw new Error("fixture failed to parse");
        linkIngestedConversation(db, { ...parsed.conversation, id }, parsed);
      }
    } else {
      await backfillSubagentSpawnTasks(db);
    }

    const { body } = await overview(CLAUDE_SESSION);

    expect(new Set(body.children.items.map((child: any) => JSON.stringify([child.id, child.task, child.model])))).toEqual(new Set([
      [`agent:claude:${CLAUDE_SESSION}:${SUBAGENT}`, "Survey the parsers", "claude-sonnet-5-5"],
      [`agent:claude:${CLAUDE_SESSION}:c0c0c0c0c0c0c0c0c`, "Check one parser", null],
      [`agent:claude:${CLAUDE_SESSION}:b0b0b0b0b0b0b0b0b`, null, null],
    ].map((row) => JSON.stringify(row))));
  });

  it.each(["ingestion", "backfill"] as const)("names each Codex child by its best record, the subagent's task name recorded by %s", async (path_) => {
    const codexRoot = path.join(testRuntimeRoot, `codex-${path_}`);
    const rollout = path.join(codexRoot, "sessions", "2026", "11", "27", `rollout-2026-11-27T01-50-59-${CHILD}.jsonl`);
    const spawn = { parent_thread_id: PARENT, depth: 1, agent_nickname: "Dirac", agent_path: "/root/registry_labels", agent_role: null };
    fs.mkdirSync(path.dirname(rollout), { recursive: true });
    fs.writeFileSync(rollout, [
      { type: "session_meta", timestamp: "2026-11-27T06:50:59.000Z", payload: { id: CHILD, cwd: "/tmp/project",
        source: { subagent: { thread_spawn: spawn } }, thread_source: "subagent", agent_nickname: "Dirac", agent_path: spawn.agent_path } },
      { type: "response_item", timestamp: "2026-11-27T06:51:00.000Z",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } },
    ].map((record) => JSON.stringify(record)).join("\n") + "\n");
    conversation({ id: "p-row", session_id: PARENT });
    conversation({ id: "c-row", session_id: CHILD, agent_id: "Dirac", parent: { row: "p-row", session_id: PARENT } });
    db.prepare("UPDATE conversations SET title = 'Codex Session' WHERE id = 'c-row'").run();
    seedCurrentPath(db, "c-row", rollout);
    conversation({ id: "c2-row", session_id: SECOND_CHILD, parent: { row: "p-row", session_id: PARENT }, started_at: "2026-10-01T10:00:05Z" });
    db.prepare("UPDATE conversations SET title = 'rlrmp2 experiment ledger archaeology', opening_line = ? WHERE id = 'c2-row'")
      .run(`[mandible child parent=codex:${PARENT} parent-role=coordinator role=archaeologist]`);
    if (path_ === "ingestion") {
      const parsed = await new CodexParser().parse(rollout);
      if (!parsed) throw new Error("fixture failed to parse");
      linkIngestedConversation(db, { ...parsed.conversation, id: "c-row" }, parsed);
    } else {
      fs.rmSync(rollout);
      const registry = new SqliteDatabase(path.join(codexRoot, "state_5.sqlite"));
      registry.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT NOT NULL, thread_source TEXT, agent_nickname TEXT, agent_path TEXT)");
      registry.prepare("INSERT INTO threads VALUES (?, ?, 'subagent', 'Dirac', ?)")
        .run(CHILD, JSON.stringify({ subagent: { thread_spawn: spawn } }), spawn.agent_path);
      registry.close();
      expect(backfillCodexSpawnTasks(db)).toMatchObject({ subagents: 1, recorded: 1 });
    }

    const { body } = await overview(PARENT);

    expect(new Set(body.children.items.map((child: any) => `${sessionDisplayName(child)} / ${child.agent}`))).toEqual(new Set([
      "registry_labels / Dirac",
      "rlrmp2 experiment ledger archaeology / archaeologist",
    ]));
  });

  it.each(["ingestion", "backfill"] as const)("gives each child the effort of its latest turn, recorded by %s, and null when its provider names none", async (path_) => {
    const root = path.join(testRuntimeRoot, `effort-${path_}`);
    const rollout = path.join(root, `rollout-2026-11-27T01-50-59-${CHILD}.jsonl`);
    const claude = path.join(root, "agent-a0a0a0a0a0a0a0a0a.jsonl");
    const quiet = path.join(root, "agent-b0b0b0b0b0b0b0b0b.jsonl");
    fs.mkdirSync(root, { recursive: true });
    const jsonl = (records: unknown[]) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    const reply = (text: string) => ({ type: "response_item", timestamp: "2026-11-27T06:51:01.000Z",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
    fs.writeFileSync(rollout, jsonl([
      { type: "session_meta", timestamp: "2026-11-27T06:50:59.000Z", payload: { id: CHILD, cwd: "/tmp/project" } },
      { type: "turn_context", timestamp: "2026-11-27T06:51:00.000Z", payload: { model: "gpt-6.2-sol", effort: "low" } },
      reply("first"),
      { type: "turn_context", timestamp: "2026-11-27T06:52:00.000Z", payload: { model: "gpt-6.2-sol", effort: "xhigh" } },
      reply("x".repeat(600_000)),
    ]));
    const user = (uuid: string) => ({ uuid, type: "user", timestamp: "2026-10-01T10:00:01Z", sessionId: CLAUDE_SESSION, isSidechain: true,
      message: { role: "user", content: "Check one parser." } });
    fs.writeFileSync(claude, jsonl([
      user("u1"),
      { type: "api-request", timestamp: "2026-10-01T10:00:02Z", sessionId: CLAUDE_SESSION, params: { model: "claude-opus-5-5", output_config: { effort: "medium" } } },
      user("u2"),
    ]));
    fs.writeFileSync(quiet, jsonl([user("u3")]));
    conversation({ id: "p-row", session_id: PARENT });
    conversation({ id: "c-row", session_id: CHILD, parent: { row: "p-row", session_id: PARENT } });
    conversation({ id: "main-row", session_id: CLAUDE_SESSION, source: "claude_code" });
    conversation({ id: "a-row", session_id: CLAUDE_SESSION, source: "claude_code", agent_id: "a0a0a0a0a0a0a0a0a",
      parent: { row: "main-row", session_id: CLAUDE_SESSION } });
    conversation({ id: "b-row", session_id: CLAUDE_SESSION, source: "claude_code", agent_id: "b0b0b0b0b0b0b0b0b",
      parent: { row: "main-row", session_id: CLAUDE_SESSION }, started_at: "2026-10-01T10:00:05Z" });
    const files: Array<[string, string, ClaudeParser | CodexParser]> = [
      ["c-row", rollout, new CodexParser()], ["a-row", claude, new ClaudeParser()], ["b-row", quiet, new ClaudeParser()],
    ];
    for (const [id, file] of files) seedCurrentPath(db, id, file);
    if (path_ === "ingestion") {
      for (const [id, file, parser] of files) {
        const parsed = await parser.parse(file);
        if (!parsed) throw new Error("fixture failed to parse");
        db.prepare("UPDATE conversations SET effort = ? WHERE id = ?").run(parsed.conversation.effort, id);
      }
    } else {
      expect(await backfillConversationEffort(db)).toMatchObject({ conversations: 3, unreadable: 0, recorded: 2 });
    }

    const effort = async (ref: string) => Object.fromEntries((await overview(ref)).body.children.items.map((child: any) => [child.id, child.effort]));
    expect(await effort(PARENT)).toEqual({ [`agent:codex:${CHILD}`]: "xhigh" });
    expect(await effort(CLAUDE_SESSION)).toEqual({
      [`agent:claude:${CLAUDE_SESSION}:a0a0a0a0a0a0a0a0a`]: "medium",
      [`agent:claude:${CLAUDE_SESSION}:b0b0b0b0b0b0b0b0b`]: null,
    });
  });

  it("names a session by its task's first line, then its title, then its agent, then its short id, never its provider", () => {
    const id = `agent:codex:${CHILD}`;
    expect(sessionDisplayName({ id, task: "Worker: lane S\nRead the brief", title: "I am a Coordinator", agent: "worker" })).toBe("Worker: lane S");
    expect(sessionDisplayName({ id, task: null, title: "Feedbax backend integration", agent: null })).toBe("Feedbax backend integration");
    expect(sessionDisplayName({ id, task: null, title: null, agent: "worker" })).toBe("worker");
    expect(sessionDisplayName({ id, task: null, title: null, agent: null })).toBe(CHILD.slice(0, 8));
  });

  it("resolves a unique prefix, lists the sessions an ambiguous prefix names, and 404s an unknown ref", async () => {
    conversation({ id: "p-row", session_id: PARENT });
    conversation({ id: "c-row", session_id: CHILD });

    const ambiguous = await overview(PARENT.slice(0, 9));
    expect(ambiguous.body.status).toBe("ambiguous");
    expect(ambiguous.body.candidates.map((c: any) => c.id).sort()).toEqual([`agent:codex:${CHILD}`, `agent:codex:${PARENT}`].sort());
    expect((await overview(PARENT.slice(0, 13))).body.session).toMatchObject({ id: `agent:codex:${PARENT}` });
    expect((await overview("ffffffff-0000")).status).toBe(404);
  });
});
