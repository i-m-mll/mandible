// `mandible agenda take` and `hand`: the request each form sends, and the moves they print.
import { describe, expect, it } from "vitest";
import { runCli, startStubDaemon } from "./helpers/cli-process.js";

const TRANSFER = {
  session: { provider: "claude", provider_session_id: "s2" },
  agenda: { id: "agenda-1", name: "harness-review", signed: true, holder: { provider: "claude", provider_session_id: "s2" }, created_at: 1 },
  moved: [{ from: { agenda_id: "agenda-0", ordinal: 3 }, item: { id: "item-1", ordinal: 7, title: "Stop the host?" } }],
  rules: [
    { ordinal: 2, title: "Suite first", body: "always run the suite\n\nbefore a commit", author: { kind: "agent", agent_ref: "agent:claude:s1:s1" } },
    { ordinal: 5, title: "Ask before deploying", body: "", author: { kind: "user" } },
  ],
};

describe("mandible agenda take and hand", () => {
  it("sends targets, a name, or items as given, and prints each move and the holder", async () => {
    const daemon = await startStubDaemon(() => ({ body: TRANSFER }));
    try {
      const forms = [
        ["take", "agent:claude:s1:s1", "agenda-item:a1b2c3d4"],
        ["take", "--named", "harness-review"],
        ["take", "--named", "harness-review", "--signed"],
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
        ["POST", "/api/agenda/take", { named: "harness-review", signed: true }],
        ["POST", "/api/agenda/hand", { to: "agent:claude:s2:s2", items: [] }],
        ["POST", "/api/agenda/hand", { to: "agent:claude:s2:s2", items: ["3", "agenda-item:a1b2c3d4"] }],
      ]);
      expect(outputs[0]).toBe("item 3 of agenda agenda-0 -> item 7\tStop the host?\nagenda agenda-1 (harness-review, signed), held by claude:s2\n"
        + "\nRules, in force until the user withdraws them:\n"
        + "rule 2: Suite first (quoted by agent:claude:s1:s1; not confirmed by the user)\n  always run the suite\n\n  before a commit\n"
        + "rule 5: Ask before deploying\n");
    } finally {
      await daemon.close();
    }
  });
});

describe("mandible agenda add --kind rule", () => {
  it("sends the quote as the rule's text, and refuses a rule without one or a quote on another kind", async () => {
    const daemon = await startStubDaemon(() => ({ status: 201, body: { item: { ordinal: 4 } } }));
    try {
      const added = await runCli(["agenda", "add", "--kind", "rule", "--title", "Suite first", "--quote", "always run the suite"], { env: daemon.env });
      expect(added.status, added.stderr).toBe(0);
      for (const form of [["--kind", "rule", "--title", "x", "-m", "y"], ["--kind", "note", "--title", "x", "--quote", "y"]]) {
        expect((await runCli(["agenda", "add", ...form], { env: daemon.env })).status).not.toBe(0);
      }
      expect(daemon.requests.map((request) => request.body)).toEqual([{ kind: "rule", title: "Suite first", quote: "always run the suite" }]);
    } finally {
      await daemon.close();
    }
  });
});

describe("mandible agenda and show", () => {
  const rule = { id: "rule-1", ordinal: 2, kind: "rule", title: "Suite first", body: "always run the suite",
    author: { kind: "agent", agent_ref: "agent:claude:s1:s1" }, created_at: 0, updated_at: 0, pinned_at: null, state: { status: "open" }, position: "rules" };
  const note = { ...rule, id: "note-1", ordinal: 3, kind: "note", title: "Port 4100", body: "", author: { kind: "user" }, pinned_at: 0,
    position: "notes" };

  it("prints each rule in full and marked until the user confirms it, apart from the other open items", async () => {
    const daemon = await startStubDaemon((request) => ({ body: request.url === "/api/agenda/review"
      ? { url: "https://mandible.test/overview", approvals: [], reminders: [], items: [note, rule] }
      : { item: rule, submissions: [], moves: [] } }));
    try {
      const agenda = await runCli(["agenda"], { env: daemon.env });
      expect(agenda.status, agenda.stderr).toBe(0);
      expect(agenda.stdout).toMatch(/^https:\/\/mandible\.test\/overview\n\nRules:\nrule 2: Suite first \(quoted by agent:claude:s1:s1; not confirmed by the user\)\n {2}always run the suite\n\nOpen items:\n {2}3\tnote\tnotes\tPort 4100\t\S+\tpinned\n$/);
      const shown = await runCli(["agenda", "show", "2"], { env: daemon.env });
      expect(shown.status, shown.stderr).toBe(0);
      expect(shown.stdout).toContain("added by: agent:claude:s1:s1, ");
      expect(shown.stdout).toContain("quoted by an agent; not confirmed by the user");
    } finally {
      await daemon.close();
    }
  });

  it("prints the line that the agenda needs showing after its link", async () => {
    const line = "Mandible: this session's agenda is not on screen (a page has it open but hidden); item 3 is the user's move. Show https://mandible.test/agenda?session=s1";
    const daemon = await startStubDaemon(() => ({ body: { url: "https://mandible.test/agenda?session=s1", approvals: [], reminders: [], items: [],
      needs_showing: { items: [3], url: "https://mandible.test/agenda?session=s1", screen: "hidden", line } } }));
    try {
      const agenda = await runCli(["agenda"], { env: daemon.env });
      expect(agenda.status, agenda.stderr).toBe(0);
      expect(agenda.stdout).toBe(`https://mandible.test/agenda?session=s1\n${line}\n`);
    } finally {
      await daemon.close();
    }
  });

  it("gives each submission's attestation, with the reason a signature is invalid", async () => {
    const submission = { submission_id: "s", round_id: "r", created_at: 0, current_version: true, received: true, answers: [], annotations: [] };
    const daemon = await startStubDaemon(() => ({ body: { item: rule, moves: [], submissions: [
      { ...submission, ordinal: 1, attestation: { state: "unattested", reason: "checkpoint" } },
      { ...submission, ordinal: 2, attestation: { state: "signed", fingerprint: "SHA256:x", credential_id: "c", issued_at: 0 } },
      { ...submission, ordinal: 3, attestation: { state: "invalid", reason: "The signature does not verify over the statement." } },
    ] } }));
    try {
      const shown = await runCli(["agenda", "show", "2"], { env: daemon.env });
      expect(shown.status, shown.stderr).toBe(0);
      expect(shown.stdout.split("\n").filter((line) => line.startsWith("submission")).map((line) => line.split(", ").slice(0, 2).join(", "))).toEqual([
        "submission 1, unattested", "submission 2, signed", "submission 3, invalid (The signature does not verify over the statement.)",
      ]);
    } finally {
      await daemon.close();
    }
  });

  it("addresses `show` by an agenda-item ref and prints the item's ref", async () => {
    const item = { id: "a1b2c3d4-0000-4000-8000-000000000000", short_id: "a1b2c3d4", ordinal: 7, kind: "ask", title: "Stop the host?",
      body: "", author_agent_ref: "agent:claude:s1:s1", created_at: 0, updated_at: 0, state: { status: "open" }, position: "your_move" };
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
