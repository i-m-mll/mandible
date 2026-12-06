import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

const FIXTURES = path.resolve("test/fixtures/hook-payloads");
const fixture = (name: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), "utf8"));

// What each provider takes from a hook's stdout, per its documentation and the captured runs.
const json = (stdout: string) => JSON.parse(stdout) as Record<string, any>;
const context = (event: string) => (stdout: string) => { const out = json(stdout); return out.hookSpecificOutput.hookEventName === event ? out.hookSpecificOutput.additionalContext : null; };
const block = (stdout: string) => { const out = json(stdout); return out.decision === "block" ? out.reason : null; };
const plain = (stdout: string) => stdout.trimEnd();
// A subagent's refusal carries the owed text and then an instruction that keeps its report.
const subagentBlock = (stdout: string) => {
  const reason = block(stdout);
  const [owedText, instruction] = typeof reason === "string" ? reason.split(/\n\n(?=[^\n]*$)/) : [];
  return instruction?.trim() ? owedText : null;
};
const CASES: Array<{ provider: string; payload: string; read: (stdout: string) => unknown; event: string; agent?: string }> = [
  { provider: "claude", payload: "claude-UserPromptSubmit", read: plain, event: "turn_start" },
  { provider: "claude", payload: "claude-PostToolUse", read: context("PostToolUse"), event: "step" },
  { provider: "claude", payload: "claude-PostToolUse-subagent", read: context("PostToolUse"), event: "step", agent: "a4e1c2b7d9f03a6e" },
  { provider: "claude", payload: "claude-Stop", read: block, event: "turn_end" },
  { provider: "claude", payload: "claude-SubagentStop", read: subagentBlock, event: "turn_end", agent: "ade6b38138887a92d" },
  { provider: "claude", payload: "claude-SessionStart-compact", read: context("SessionStart"), event: "compacted" },
  { provider: "codex", payload: "codex-UserPromptSubmit", read: plain, event: "turn_start" },
  { provider: "codex", payload: "codex-PostToolUse", read: context("PostToolUse"), event: "step" },
  { provider: "codex", payload: "codex-Stop", read: block, event: "turn_end" },
  { provider: "codex", payload: "codex-SubagentStop", read: subagentBlock, event: "turn_end", agent: "01a2050f-4635-7243-8df4-f0885045c92a" },
  { provider: "codex", payload: "codex-SessionStart-compact", read: context("SessionStart"), event: "compacted" },
  { provider: "antigravity", payload: "antigravity-PreInvocation", read: (stdout) => json(stdout).injectSteps[0].systemMessage.systemMessage, event: "turn_start" },
  { provider: "antigravity", payload: "antigravity-Stop", read: (stdout) => { const out = json(stdout); return out.decision === "continue" ? out.reason : null; }, event: "turn_end" },
];
const sessionOf = (payload: Record<string, unknown>) => (payload.session_id ?? payload.conversationId) as string;

const ROWS = ["Mandible: message 1a2b3c4d from agent:codex:t1:\nRebase onto main.\nMandible: end of message 1a2b3c4d", "Mandible: merge request 01234567 expired."];
// Rows handed over in one call are separated by a blank line.
const TEXT = ROWS.join("\n\n");
let dir: string, socket: string, server: http.Server;
let owed: Array<{ id: string; text: string }>;
let deliveredStatus: number;
const seen: Array<{ url: string; body: unknown }> = [];

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "notices-hook-"));
  socket = path.join(dir, "s.sock");
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      seen.push({ url: req.url!, body: JSON.parse(body) });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/notices/collect") res.end(JSON.stringify({ notices: owed }));
      else { res.statusCode = deliveredStatus; res.end("{}"); }
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
});
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  seen.length = 0;
  owed = ROWS.map((text, i) => ({ id: `n${i}`, text }));
  deliveredStatus = 200;
});

const ROUTE_ENV = ["CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN"];

function runHook(provider: string, payload: unknown, target = socket, extra: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, MANDIBLE_SOCKET: target };
  for (const key of ROUTE_ENV) delete env[key];
  return new Promise((resolve) => {
    const child = spawn(process.execPath.includes("bun") ? process.execPath : "bun", ["--no-install", path.resolve("src/cli/hook-notices.ts"), provider],
      { env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  });
}

it.each(CASES)("hands owed text to $provider at $payload in the provider's shape and confirms it", async ({ provider, payload, read, event, agent }) => {
  const input = fixture(payload);
  const result = await runHook(provider, input);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(read(result.stdout)).toBe(TEXT);
  expect(seen).toEqual([
    { url: "/api/notices/collect", body: { provider, session_id: sessionOf(input), event, ...(agent ? { agent_id: agent } : {}) } },
    { url: "/api/notices/delivered", body: { ids: ["n0", "n1"] } },
  ]);
});

it("registers the Claude session's inbox route from its environment with the collect request", async () => {
  owed = [];
  const input = fixture("claude-Stop");
  expect((await runHook("claude", input, socket, { CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/7.sock", CLAUDE_CODE_MESSAGING_TOKEN: "t0k" })).code).toBe(0);
  expect(seen).toEqual([{ url: "/api/notices/collect",
    body: { provider: "claude", session_id: sessionOf(input), event: "turn_end", route: { provider: "claude", socket: "/tmp/cc-socks/7.sock", token: "t0k" } } }]);
});

it.each(CASES)("prints nothing for $payload when nothing is owed, after one request", async ({ provider, payload }) => {
  owed = [];
  expect(await runHook(provider, fixture(payload))).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(seen.map((request) => request.url)).toEqual(["/api/notices/collect"]);
});

it.each([["claude", "claude-Stop-continuing"], ["codex", "codex-Stop-continuing"], ["antigravity", "antigravity-Stop-continuing"]])(
  "does not refuse a %s Stop a second time in the same turn", async (provider, payload) => {
    expect(await runHook(provider, fixture(payload))).toEqual({ code: 0, stdout: "", stderr: "" });
  });

it("tells the daemon a later model call of an Antigravity turn is a step, and ignores a session start that is not a compaction", async () => {
  owed = [];
  expect((await runHook("antigravity", { ...fixture("antigravity-PreInvocation"), invocationNum: 2 })).code).toBe(0);
  expect(seen).toEqual([{ url: "/api/notices/collect", body: { provider: "antigravity", session_id: sessionOf(fixture("antigravity-PreInvocation")), event: "step" } }]);
  seen.length = 0;
  for (const provider of ["claude", "codex"]) {
    expect(await runHook(provider, { ...fixture(`${provider}-SessionStart-compact`), source: "startup" })).toEqual({ code: 0, stdout: "", stderr: "" });
  }
  expect(seen).toEqual([]);
});

it("fails with a non-blocking exit when the daemon is unreachable or delivery is not confirmed", async () => {
  expect(await runHook("codex", fixture("codex-Stop"), path.join(dir, "absent.sock"))).toMatchObject({ code: 1, stdout: "" });
  deliveredStatus = 500;
  expect((await runHook("antigravity", fixture("antigravity-Stop"))).code).toBe(1);
});

it("fails with a non-blocking exit on an event it does not handle, an unknown provider, or a malformed payload", async () => {
  const preToolUse = { ...fixture("claude-PostToolUse"), hook_event_name: "PreToolUse" };
  const results = await Promise.all([
    runHook("claude", preToolUse), runHook("gemini", fixture("claude-Stop")), runHook("claude", "not json"),
    runHook("antigravity", fixture("codex-Stop")),
  ]);
  expect(results.map((result) => [result.code, result.stdout])).toEqual([[1, ""], [1, ""], [1, ""], [1, ""]]);
  expect(seen).toEqual([]);
});
