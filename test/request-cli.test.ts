// @vitest-environment node
/**
 * The read-side request commands and staged-action guards, as only a spawn shows
 * them: `request list` matches a repo by its registered path;
 * `request check` frames a stale queue entry as remediation; and every
 * staged-action mutation carries integer CAS guards or never leaves the client.
 */
import { realpathSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import { fileRpc, runCli, scratchDir, startStubDaemon, type StubHandler } from "./helpers/cli-process.js";
import type { RequestConvergence } from "../src/types.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function daemon(handler: StubHandler) {
  const stub = await startStubDaemon(handler);
  cleanups.push(() => stub.close());
  return stub;
}

describe("request list", () => {
  it("matches a repo by its registered path", async () => {
    const requests = [
      { id: "11111111-1111-4111-8111-111111111111", status: "pending", repo: "mandible", head_branch: "feature/a", base_branch: "main", title: "A" },
      { id: "22222222-2222-4222-8222-222222222222", status: "pending", repo: "dotfiles", head_branch: "feature/b", base_branch: "main", title: "B" },
    ];
    const stub = await daemon(({ url }) => {
      if (url.startsWith("/api/requests/queue")) return { body: { requests } };
      if (url.startsWith("/api/issues?")) return { body: [{ repo_id: "mandible", repo_name: "mandible", repo_root: "/tmp/registered/mandible", issues: [] }] };
      return undefined;
    });

    const byPath = await runCli(["request", "list", "--repo", "/tmp/registered/mandible", "--json"], { env: stub.env });

    expect(byPath.status, byPath.stderr).toBe(0);
    expect(JSON.parse(byPath.stdout).requests.map((request: { repo: string }) => request.repo)).toEqual(["mandible"]);
  });

  it("prints the daemon's refusal of a --tag rather than reporting it unreachable", async () => {
    const error = "\"bug\" is reserved; it is a value of the issue kind field";
    const stub = await daemon(({ url }) => url.startsWith("/api/requests/queue") ? { status: 400, body: { error, code: "invalid_tag" } } : undefined);

    const result = await runCli(["request", "list", "--tag", "bug"], { env: stub.env });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is reserved; it is a value of the issue kind field");
    expect(result.stderr).not.toContain("could not reach");
  });
});

describe("request check", () => {
  it("sends a relative --cwd as an absolute path (a763056)", async () => {
    const bodies: unknown[] = [];
    const stub = await daemon(({ method, url, body }) => {
      if (method !== "POST" || url !== "/api/requests/check") return undefined;
      bodies.push(body);
      return { body: { check: { status: "clean", repo: "repo", base_branch: "main", head_branch: "feature/live", checked_requests: 0, conflicts: [] } } };
    });
    const cwd = scratchDir("request-check-relative-cwd");

    const result = await runCli(["request", "check", "--repo", "repo", "--branch", "feature/live", "--cwd", "."], { cwd, env: stub.env });

    expect(result.status, result.stderr).toBe(0);
    expect(bodies).toHaveLength(1);
    expect(realpathSync((bodies[0] as { cwd: string }).cwd)).toBe(realpathSync(cwd));
  });

  it("keeps a publication-blocked candidate mergeable and names the blocker", async () => {
    const stub = await daemon(({ method, url }) => method === "POST" && url === "/api/requests/check"
      ? {
        body: {
          check: {
            status: "clean", repo: "repo", base_branch: "main", head_branch: "feature/live", checked_requests: 0, conflicts: [],
            publication_blocker: { code: "runtime_handoff_lock", message: "Mandible is still installing the self-update from request abc." },
          },
        },
      }
      : undefined);

    const result = await runCli(["request", "check", "--repo", "repo", "--branch", "feature/live"], { cwd: scratchDir("request-check-blocked"), env: stub.env });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Request check: clean");
    expect(result.stdout).toContain("Publication blocked: Mandible is still installing the self-update from request abc.");
  });

  it("renders a stale queue request as remediation, not a conflict (fbf2a58)", async () => {
    const stub = await daemon(({ method, url }) => method === "POST" && url === "/api/requests/check"
      ? {
        body: {
          check: {
            status: "stale_request", repo: "repo", base_branch: "main", head_branch: "feature/live", checked_requests: 0, conflicts: [],
            stale_requests: [{
              request_id: "1504906a-dead-beef",
              head_branch: "feature/gone",
              message: "Queued request 1504906a-dead-beef references head branch 'feature/gone', which no longer exists.",
            }],
            reason: "1 queued request(s) reference a head branch that no longer exists.",
          },
        },
      }
      : undefined);

    const result = await runCli(["request", "check", "--repo", "repo", "--branch", "feature/live"], { cwd: scratchDir("request-check"), env: stub.env });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("stale queue request");
    expect(result.stderr).toContain("1504906a-dead-beef");
    expect(result.stderr).not.toContain("Request check: conflict");
    expect(result.stderr.toLowerCase()).not.toContain("dirty");
  });
});

describe("request action", () => {
  const forms: Record<string, string[]> = {
    add: ["req1", "--kind", "comment_add", "--issue", "abc", "--body", "Hello"],
    edit: ["req1", "act1", "--kind", "tag_add", "--issue", "abc", "--tag", "ready"],
    rm: ["req1", "act1"],
  };

  it("sends the CAS guards as integers and refuses a missing or invalid guard before transport", async () => {
    const { env, responder } = fileRpc(() => ({ status: 200, body: { action: { id: "act1" }, action_id: "act1", deleted: true } }));
    cleanups.push(() => responder.stop());

    const refused = await Promise.all(Object.entries(forms).map(([subcommand, args]) =>
      runCli(["request", "action", subcommand, ...args, "--expected-custody-generation", "2"], { env })));
    for (const result of refused) {
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("--expected-revision");
    }
    expect(responder.requests).toEqual([]);

    const sent = await Promise.all(Object.entries(forms).map(([subcommand, args]) =>
      runCli(["request", "action", subcommand, ...args, "--expected-revision", "4", "--expected-custody-generation", "3"], { env })));

    for (const result of sent) expect(result.status, result.stderr).toBe(0);
    expect(responder.requests.map((request) => request.body)).toEqual(Object.keys(forms).map(() =>
      expect.objectContaining({ expected_revision: 4, expected_custody_generation: 3 })));
  });
});

it('retires a failed delivery with guarded explicit intent and displays truthful retired failure', async () => {
  const id = '12345678-1234-4123-8123-123456789abc';
  const { env, responder } = fileRpc(({ method }) => ({ status: 200, body: method === 'POST'
    ? { request_id: id, retirement: { state: 'retired', cleanup: 'pending' } }
    : { id, status: 'completed', title: 'Failed delivery', command: 'merge', outcome_report: { steps: [
      { kind: 'hook', hook_id: 'builtin-mandible-rebuild', required: true, state: 'skipped', reason: 'retired' },
    ] } } }));
  cleanups.push(() => responder.stop());
  const result = await runCli(['request', 'retire-delivery', id, '--reason', 'Replaced by corrected delivery', '--expected-revision', '4', '--expected-custody-generation', '2'], { env });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('retired; cleanup pending');
  expect(responder.requests[0]).toMatchObject({ method: 'POST', path: `/api/requests/${id}/retire-delivery`,
    body: { reason: 'Replaced by corrected delivery', expected_revision: 4, expected_custody_generation: 2 } });
  const show = await runCli(['request', 'show', id], { env });
  expect(show.status, show.stderr).toBe(0);
  expect(show.stdout).toMatch(/hook skipped, retired \(1\): builtin-mandible-rebuild/);
});

describe("request handoff verification", () => {
  const requestId = "12345678-1234-4123-8123-123456789abc";
  const pendingReason = "The backend is ready, but the updated desktop has not been observed. Quit and reopen the installed app.";
  const originalFailure = "Candidate daemon reported a concrete SQLite constraint failure.";
  const convergence = (state: "pending" | "failed" | "complete"): RequestConvergence => ({
    state,
    hooks: [{ hook_id: "builtin-mandible-rebuild", label: "Runtime update", state, required: true,
      attempts: 1, max_attempts: 1, exit_code: state === "failed" ? 1 : null,
      failure: state === "failed" ? originalFailure : null, command_digest: "fixture-command",
      started_at: 1, finished_at: state === "pending" ? null : 2 }],
  });

  it.each(["pending", "failed"] as const)("keeps an incomplete recovery separate from %s convergence", async state => {
    const response = { request_id: requestId, convergence: convergence(state),
      verification: { outcome: "pending", reason: pendingReason, retainedFailure: state === "failed" } };
    const { env, responder } = fileRpc(() => ({ status: 200, body: response }));
    cleanups.push(() => responder.stop());
    const human = await runCli(["request", "handoff", "recover", requestId], { env });

    expect(human.status, human.stderr).toBe(0);
    expect(human.stdout).toMatch(/verification.*(?:pending|unconfirmed)/i);
    expect(human.stdout).toContain(pendingReason);
    expect(human.stdout).not.toMatch(/\brecovered\b/i);
    if (state === "failed") expect(human.stdout).toContain(originalFailure);
    else expect(human.stdout).not.toContain(originalFailure);
    expect(responder.requests.map(({ method, path, body }) => ({ method, path, body }))).toEqual(
      [{ method: "POST", path: `/api/requests/${requestId}/retry-convergence`,
        body: { mode: "verify-current" } }],
    );
  });

  it("reports recovery only after confirmation and notes the holder it passed over", async () => {
    const response = { request_id: requestId, convergence: convergence("complete"), verification: { outcome: "confirmed" },
      custody_passed_over: { user_id: "agent-user", user_slug: "claude-agent", session_id: "agent:claude:abcdef1234" } };
    const { env, responder } = fileRpc(() => ({ status: 200, body: response }));
    cleanups.push(() => responder.stop());
    const result = await runCli(["request", "handoff", "recover", requestId], { env });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr.trim().split("\n").filter(line => line.includes("claude-agent"))).toEqual(
      ["Note: claude-agent (session agent:claude:abcdef1234) holds custody of this item and keeps it."]);
    expect(result.stdout).toMatch(/\brecovered\b/i);
    expect(result.stdout).toContain("complete");
    expect(result.stdout).not.toMatch(/verification.*(?:pending|unconfirmed)/i);
    expect(responder.requests.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      { method: "POST", path: `/api/requests/${requestId}/retry-convergence`, body: { mode: "verify-current" } },
    ]);
  });

  it.each(["verification-pending", "failed"])("shows the last pending observation without hiding a %s lock", async phase => {
    const response = { lock: { file: "/fixture/runtime-handoff.lock", requestId, phase,
      journalPath: "/fixture/handoff/journal.json", bindingDigest: "a".repeat(64),
      ...(phase === "failed" ? { error: originalFailure } : {}),
      lastObservation: { outcome: "pending", reason: pendingReason, observedAt: 3 } },
      cleanups: [{ request_id: requestId, reason: "Quit or restart: claude --resume fixture (pid 7)", blockers: [], attempted_at: 4 }] };
    const { env, responder } = fileRpc(() => ({ status: 200, body: response }));
    cleanups.push(() => responder.stop());
    const human = await runCli(["request", "handoff", "status"], { env });

    expect(human.status, human.stderr).toBe(0);
    expect(human.stdout).toMatch(/lock held/i);
    expect(human.stdout).toContain(phase);
    expect(human.stdout).toMatch(/verification.*(?:pending|unconfirmed)/i);
    expect(human.stdout).toContain(pendingReason);
    if (phase === "failed") expect(human.stdout).toContain(originalFailure);
    expect(human.stdout).toContain(`${requestId.slice(0, 8)}: Quit or restart: claude --resume fixture (pid 7)`);
    expect(responder.requests.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "GET", path: "/api/runtime-handoff/lock" },
    ]);
  });
});
