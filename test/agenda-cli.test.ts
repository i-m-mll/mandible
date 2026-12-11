// `mandible agenda take` and `hand`: the request each form sends, and the moves they print.
import { describe, expect, it } from "vitest";
import { runCli, startStubDaemon } from "./helpers/cli-process.js";

const TRANSFER = {
  session: { provider: "claude", provider_session_id: "s2" },
  agenda: { id: "agenda-1", name: "harness-review", holder: { provider: "claude", provider_session_id: "s2" }, created_at: 1 },
  moved: [{ from: { agenda_id: "agenda-0", ordinal: 3 }, item: { id: "item-1", ordinal: 7, title: "Stop the host?" } }],
};

describe("mandible agenda take and hand", () => {
  it("sends targets, a name, or items as given, and prints each move and the holder", async () => {
    const daemon = await startStubDaemon(() => ({ body: TRANSFER }));
    try {
      const forms = [
        ["take", "agent:claude:s1:s1", "agenda-item:a1b2c3d4"],
        ["take", "--named", "harness-review"],
        ["hand", "--to", "agent:claude:s2:s2"],
        ["hand", "--to", "agent:claude:s2:s2", "3", "agenda-item:a1b2c3d4"],
      ];
      const outputs = [];
      for (const form of forms) {
        const result = await runCli(["agenda", ...form], { env: daemon.env });
        expect(result.status, result.stderr).toBe(0);
        outputs.push(result.stdout);
      }
      expect(daemon.requests.map((request) => [request.method, request.url, request.body])).toEqual([
        ["POST", "/api/agenda/take", { targets: ["agent:claude:s1:s1", "agenda-item:a1b2c3d4"] }],
        ["POST", "/api/agenda/take", { named: "harness-review" }],
        ["POST", "/api/agenda/hand", { to: "agent:claude:s2:s2", items: [] }],
        ["POST", "/api/agenda/hand", { to: "agent:claude:s2:s2", items: ["3", "agenda-item:a1b2c3d4"] }],
      ]);
      expect(outputs[0]).toBe("item 3 of agenda agenda-0 -> item 7\tStop the host?\nagenda agenda-1 (harness-review), held by claude:s2\n");
    } finally {
      await daemon.close();
    }
  });

  it("addresses `show` by an agenda-item ref and prints the item's ref", async () => {
    const item = { id: "a1b2c3d4-0000-4000-8000-000000000000", short_id: "a1b2c3d4", ordinal: 7, kind: "ask", title: "Stop the host?",
      body: "", author_agent_ref: "agent:claude:s1:s1", created_at: 0, updated_at: 0, state: { status: "open" } };
    const daemon = await startStubDaemon(() => ({ body: { item, submissions: [], moves: [] } }));
    try {
      const result = await runCli(["agenda", "show", "agenda-item:a1b2c3d4"], { env: daemon.env });
      expect(result.status, result.stderr).toBe(0);
      expect(daemon.requests.map((request) => request.url)).toEqual(["/api/agenda/items/agenda-item%3Aa1b2c3d4"]);
      expect(result.stdout.split("\n").slice(0, 2)).toEqual(["item 7 [ask, open] Stop the host?", "ref: agenda-item:a1b2c3d4"]);
    } finally {
      await daemon.close();
    }
  });
});
