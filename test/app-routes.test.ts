import { describe, expect, it } from "vitest";
import { appHref, parseAppPath, viewTabFromId, type AppRoute } from "../src/app-routes.js";

describe("app route table", () => {
  it("round-trips entity refs through their path, keeping typed-ref punctuation literal", () => {
    const cases: Array<[AppRoute, string]> = [
      [{ kind: "entity", entity: "issue", ref: "mandible/abc1234" }, "/issue/mandible/abc1234"],
      [{ kind: "entity", entity: "artifact", ref: "artifact-series:abcdef1@3" }, "/artifact/artifact-series:abcdef1@3"],
      [{ kind: "entity", entity: "briefing", ref: "a b?c#d%e" }, "/briefing/a%20b%3Fc%23d%25e"],
      [{ kind: "view", tab: "briefing" }, "/briefing"],
      [{ kind: "startup" }, "/"],
    ];
    for (const [route, path] of cases) {
      const href = appHref(route, { sidebar: "hidden", agent_session: "s", empty: "" });
      expect(href).toBe(`${path}?sidebar=hidden&agent_session=s`);
      const url = new URL(href, "https://app.mandible.localhost:19420");
      expect(parseAppPath(url.pathname)).toEqual(route);
    }
  });

  it("drops the retired request paths while saved tab ids still name the Requests view", () => {
    expect(parseAppPath("/requests")).toEqual({ kind: "view", tab: "requests" });
    expect(parseAppPath("/auth")).toEqual({ kind: "not_found", path: "/auth" });
    expect(parseAppPath("/auth/abc1234")).toEqual({ kind: "not_found", path: "/auth/abc1234" });
    expect(viewTabFromId("auth")).toBe("requests");
  });
});
