import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HostUserPreferencesStore } from "../src/host-user-preferences.js";
import { registerHostUserPreferencesRoutes } from "../src/routes/host-user-preferences.js";
import type {
  ResolvedClientIdentity,
  ResponseLike,
  RouteHandler,
  RouteRegistrar,
} from "../src/server.js";

class TestRoutes implements RouteRegistrar {
  private readonly handlers = new Map<string, RouteHandler>();
  get(routePath: string, handler: RouteHandler): void { this.handlers.set(`GET ${routePath}`, handler); }
  post(routePath: string, handler: RouteHandler): void { this.handlers.set(`POST ${routePath}`, handler); }
  put(routePath: string, handler: RouteHandler): void { this.handlers.set(`PUT ${routePath}`, handler); }
  patch(routePath: string, handler: RouteHandler): void { this.handlers.set(`PATCH ${routePath}`, handler); }
  delete(routePath: string, handler: RouteHandler): void { this.handlers.set(`DELETE ${routePath}`, handler); }
  handler(method: string, routePath: string): RouteHandler {
    const handler = this.handlers.get(`${method} ${routePath}`);
    if (!handler) throw new Error(`Missing ${method} handler`);
    return handler;
  }
}

async function callSidebarOrder(
  routes: TestRoutes,
  method: "GET" | "PUT",
  body?: unknown,
  user: ResolvedClientIdentity | null = identity(),
) {
  const res = response();
  const routePath = "/api/host-preferences/sidebar-order";
  await routes.handler(method, routePath)({
    method,
    url: routePath,
    params: {},
    query: {},
    body,
    client_identity: user,
  }, res);
  return { statusCode: res.statusCode, payload: res.payload };
}

function identity(userId = "user-stable-1"): ResolvedClientIdentity {
  return {
    user_id: userId,
    slug: "operator",
    method: "api_token",
    credential_id: null,
    source: "http_bearer",
  };
}

function response(): ResponseLike & { statusCode: number; payload: unknown } {
  return {
    statusCode: 200,
    payload: null,
    status(code: number): ResponseLike { this.statusCode = code; return this; },
    json(payload: unknown): void { this.payload = payload; },
  };
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-host-preferences-"));
  roots.push(root);
  return root;
}

const EMPTY = { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} };

describe("host user sidebar order", () => {
  it("rejects stale and malformed sidebar order writes without losing the durable value", async () => {
    const root = tempRoot();
    const routes = new TestRoutes();
    registerHostUserPreferencesRoutes(routes, new HostUserPreferencesStore(root));
    const value = { pins: { issues: ["b", "a"] }, briefingTopLevelIds: null, projectOrder: ["prj-two", "prj-one"], categories: {}, sorts: {} };
    await callSidebarOrder(routes, "PUT", { value, expected_revision: 0 });

    expect(await callSidebarOrder(routes, "PUT", {
      value: { ...value, pins: { issues: ["a", "b"] } },
      expected_revision: 0,
    })).toMatchObject({
      statusCode: 409,
      payload: { code: "preference_revision_conflict", current: { value, revision: 1 } },
    });
    for (const invalid of [
      { ...value, pins: { issues: ["duplicate", "duplicate"] } },
      { ...value, pins: { timeline: ["a"] } },
      { ...value, projectOrder: null },
      { ...value, categories: { issues: [{ id: "c1", label: "Now", itemIds: ["a"] }, { id: "c2", label: "Later", itemIds: ["a"] }] } },
      { ...value, categories: { issues: [{ id: "c1", label: " ", itemIds: [] }] } },
      { ...value, sorts: { issues: { rest: "sideways" } } },
      { ...value, sorts: { issues: { " ": "natural" } } },
      { ...value, sorts: { timeline: { rest: "natural" } } },
    ]) {
      expect(await callSidebarOrder(routes, "PUT", { value: invalid, expected_revision: 1 }))
        .toMatchObject({ statusCode: 400, payload: { code: "invalid_sidebar_order" } });
    }
    expect(await callSidebarOrder(routes, "GET")).toMatchObject({ payload: { value, revision: 1 } });

    fs.writeFileSync(path.join(root, "user-stable-1.sidebar-order.json"), "{broken", { mode: 0o600 });
    expect(await callSidebarOrder(routes, "GET")).toMatchObject({
      statusCode: 500,
      payload: { code: "host_preferences_invalid_file" },
    });
  });

  it("keeps each view's pins, categories and the shared project order across independently constructed stores", async () => {
    const root = tempRoot();
    const first = new HostUserPreferencesStore(root);
    const second = new HostUserPreferencesStore(root);
    expect(await first.readSidebarOrder("user-stable-1")).toEqual({
      version: 1, key: "sidebar_order", value: EMPTY, revision: 0,
    });

    const value = {
      pins: { issues: ["issue-c", "issue-a"], spaces: ["space-b"] },
      briefingTopLevelIds: null,
      projectOrder: ["prj-two", "prj-one"],
      categories: {
        issues: [
          { id: "cat-later", label: "Later", itemIds: ["issue-d"] },
          { id: "cat-empty", label: "Empty", itemIds: [] },
        ],
        chat: [{ id: "cat-reading", label: "Reading", itemIds: ["chat-a", "chat-b"] }],
      },
      sorts: {
        issues: { pinned: "manual", "grouping:project": "updated:desc", "project:prj-one": "title:asc", rest: "natural" },
      },
    };
    await first.writeSidebarOrder("user-stable-1", 0, value);
    expect(await second.readSidebarOrder("user-stable-1")).toEqual({
      version: 1, key: "sidebar_order", value, revision: 1,
    });
    expect(fs.statSync(path.join(root, "user-stable-1.sidebar-order.json")).mode & 0o077).toBe(0);
  });

  it("reads a version 2 file written before section sorts with no sorts and its other values unchanged", async () => {
    const root = tempRoot();
    const before = {
      pins: { issues: ["issue-a"] },
      briefingTopLevelIds: null,
      projectOrder: ["prj-one"],
      categories: { issues: [{ id: "cat-now", label: "Now", itemIds: ["issue-b"] }] },
    };
    fs.writeFileSync(path.join(root, "user-stable-1.sidebar-order.json"), JSON.stringify({
      version: 2, userId: "user-stable-1", revision: 2, value: before,
    }));
    expect(await new HostUserPreferencesStore(root).readSidebarOrder("user-stable-1")).toEqual({
      version: 1, key: "sidebar_order", value: { ...before, sorts: {} }, revision: 2,
    });
  });

  it("carries version 1 Chat pins and Chat's shown projects into the shared order once", async () => {
    const root = tempRoot();
    fs.writeFileSync(path.join(root, "user-stable-1.json"), JSON.stringify({
      version: 1,
      userId: "user-stable-1",
      revision: 3,
      settings: {
        chatShownProjects: [
          { projectId: "prj-two", checkoutId: "checkout-two" },
          { projectId: "prj-one", checkoutId: "checkout-one" },
        ],
        appTheme: "dark",
      },
    }));
    fs.writeFileSync(path.join(root, "user-stable-1.sidebar-order.json"), JSON.stringify({
      version: 1,
      userId: "user-stable-1",
      revision: 4,
      value: { pinnedConversationIds: ["chat-b", "chat-a"], briefingTopLevelIds: ["group:one"] },
    }));
    const store = new HostUserPreferencesStore(root);
    const expected = {
      pins: { chat: ["chat-b", "chat-a"] },
      briefingTopLevelIds: ["group:one"],
      projectOrder: ["prj-two", "prj-one"],
    };
    expect(await store.readSidebarOrder("user-stable-1")).toMatchObject({ value: expected, revision: 4 });

    await store.writeAppTheme("user-stable-1", 3, "light");
    expect(await store.readSidebarOrder("user-stable-1")).toMatchObject({ value: expected, revision: 4 });
    expect(await store.readAppTheme("user-stable-1")).toMatchObject({ value: "light", revision: 4 });
  });

  it("takes the starred chats as Chat's pins once, for a file that never pinned in Chat", async () => {
    const root = tempRoot();
    const write = (userId: string, pins: Record<string, string[]>) => fs.writeFileSync(
      path.join(root, `${userId}.sidebar-order.json`),
      JSON.stringify({ version: 2, userId, revision: 2, value: { ...EMPTY, pins } }),
    );
    write("user-unpinned", { briefings: ["b"] });
    write("user-pinned", { chat: ["chat-kept"] });
    let stars = ["chat-starred"];
    const store = new HostUserPreferencesStore(root, () => stars);

    expect((await store.readSidebarOrder("user-unpinned")).value.pins).toEqual({ briefings: ["b"], chat: ["chat-starred"] });
    expect((await store.readSidebarOrder("user-pinned")).value.pins).toEqual({ chat: ["chat-kept"] });
    expect((await store.readSidebarOrder("user-fresh")).value.pins).toEqual({ chat: ["chat-starred"] });
    stars = ["chat-starred", "chat-starred-later"];
    await store.writeSidebarOrder("user-unpinned", 2, { ...EMPTY, pins: { chat: [] } });
    expect((await store.readSidebarOrder("user-unpinned")).value.pins).toEqual({ chat: [] });
    expect((await store.readSidebarOrder("user-fresh")).value.pins).toEqual({ chat: ["chat-starred"] });
  });

  it("seeds the shared project order from Chat's shown projects when no sidebar order exists", async () => {
    const root = tempRoot();
    fs.writeFileSync(path.join(root, "user-stable-1.json"), JSON.stringify({
      version: 1,
      userId: "user-stable-1",
      revision: 1,
      settings: { chatShownProjects: [{ projectId: "prj-one", checkoutId: "checkout-one" }], appTheme: null },
    }));
    const store = new HostUserPreferencesStore(root);
    await store.writeAppTheme("user-stable-1", 1, "dark");
    expect(await store.readSidebarOrder("user-stable-1")).toMatchObject({
      value: { ...EMPTY, projectOrder: ["prj-one"] },
    });
  });

  it("serializes simultaneous writers so exactly one compare-and-swap wins", async () => {
    const root = tempRoot();
    const first = new HostUserPreferencesStore(root);
    const second = new HostUserPreferencesStore(root);
    const results = await Promise.allSettled([
      first.writeSidebarOrder("user-stable-1", 0, { ...EMPTY, projectOrder: ["prj-one"] }),
      second.writeSidebarOrder("user-stable-1", 0, { ...EMPTY, projectOrder: ["prj-two"] }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const current = await first.readSidebarOrder("user-stable-1");
    expect(current.revision).toBe(1);
    expect(current.value).toEqual(
      results.find((result) => result.status === "fulfilled")!.value.value,
    );
  });

  it("fails visibly for unauthenticated callers", async () => {
    const routes = new TestRoutes();
    registerHostUserPreferencesRoutes(routes, new HostUserPreferencesStore(tempRoot()));
    expect(await callSidebarOrder(routes, "GET", undefined, null)).toMatchObject({
      statusCode: 401,
      payload: { code: "authentication_required" },
    });
  });
});
