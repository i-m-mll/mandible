import { expect, it } from "vitest";
import { CODEX_APP_CLI } from "../src/notices/wake/codex.js";
import { CLAUDE_LINK_PROMPT_LIMIT, offeredProviders, startVisibleSession, type StarterEnvironment } from "../src/notices/wake/start.js";

const THREAD = "01a20e41-e0ad-7f41-93e7-b60a33cf8bd7";
const CWD = "/Users/someone/dev/project with space";

type Run = { code: number | null; stdout: string; stderr: string };
const exit = (code: number | null, stderr = ""): Run => ({ code, stdout: "", stderr });

function environment(options: { installed?: string[]; threadStart?: () => Promise<unknown>; queue?: Run; open?: Run } = {}) {
  const runs: Array<{ command: string; args: readonly string[] }> = [];
  const requests: Array<{ method: string; params: unknown }> = [];
  let closed = 0;
  const env: StarterEnvironment = {
    home: "/nonexistent",
    alive: () => false,
    exists: (path) => (options.installed ?? [CODEX_APP_CLI, "/Applications/Claude.app"]).includes(path),
    connectCodexAppServer: async () => ({
      request: async (method, params) => {
        requests.push({ method, params });
        return options.threadStart ? options.threadStart() : { thread: { id: THREAD } };
      },
      close: async () => { closed += 1; },
    }),
    run: async (command, args) => {
      runs.push({ command, args });
      if (command === CODEX_APP_CLI) return options.queue ?? exit(0);
      if (command === "/usr/bin/open") return options.open ?? exit(0);
      throw new Error(`unexpected command ${command}`);
    },
  };
  return { env, runs, requests, closed: () => closed };
}

it("starts a Codex thread in the folder with no model, queues the prompt with the app's CLI, and wakes it in the background", async () => {
  const { env, runs, requests, closed } = environment();
  const result = await startVisibleSession({ provider: "codex", cwd: CWD, prompt: "Take these." }, env);
  expect(result).toEqual({ ok: true, value: { kind: "started", session_id: THREAD } });
  expect(requests).toEqual([{ method: "thread/start", params: { cwd: CWD, threadSource: "user" } }]);
  expect(closed()).toBe(1);
  expect(runs).toEqual([
    { command: CODEX_APP_CLI, args: ["queue", "--thread", THREAD, "--message", "Take these."] },
    { command: "/usr/bin/open", args: ["-g", `codex://threads/wake/${THREAD}`] },
  ]);
});

it("names the failing Codex step, with the thread once one exists", async () => {
  const refused = environment({ threadStart: async () => { throw new Error("not logged in"); } });
  expect(await startVisibleSession({ provider: "codex", cwd: CWD, prompt: "p" }, refused.env))
    .toEqual({ ok: false, error: { step: "thread_start", detail: "not logged in", session_id: null } });
  expect(refused.runs).toEqual([]);

  const queue = environment({ queue: exit(1, "no such thread") });
  const queued = await startVisibleSession({ provider: "codex", cwd: CWD, prompt: "p" }, queue.env);
  expect(queued).toMatchObject({ ok: false, error: { step: "queue", session_id: THREAD } });

  const wake = environment({ open: exit(1, "no handler") });
  expect(await startVisibleSession({ provider: "codex", cwd: CWD, prompt: "p" }, wake.env))
    .toMatchObject({ ok: false, error: { step: "wake", session_id: THREAD } });
});

it("opens a Claude link that carries the prompt and folder intact", async () => {
  const prompt = "Take [agenda-item:1a2b3c4d] & go: 100% done? #yes\nmandible agenda take agenda-item:1a2b3c4d +more";
  const { env, runs } = environment();
  expect(await startVisibleSession({ provider: "claude", cwd: CWD, prompt }, env)).toEqual({ ok: true, value: { kind: "composed" } });
  expect(runs).toHaveLength(1);
  const link = new URL(runs[0].args[0]);
  expect(`${link.protocol}//${link.host}${link.pathname}`).toBe("claude://code/new");
  expect(link.searchParams.get("q")).toBe(prompt);
  expect(link.searchParams.get("folder")).toBe(CWD);
});

it("refuses a Claude prompt the app would truncate, opening nothing", async () => {
  const { env, runs } = environment();
  const result = await startVisibleSession({ provider: "claude", cwd: CWD, prompt: "x".repeat(CLAUDE_LINK_PROMPT_LIMIT + 1) }, env);
  expect(result).toMatchObject({ ok: false, error: { step: "prompt_too_long" } });
  expect(runs).toEqual([]);
  expect(await startVisibleSession({ provider: "claude", cwd: CWD, prompt: "x".repeat(CLAUDE_LINK_PROMPT_LIMIT) }, env)).toMatchObject({ ok: true });
});

it("offers, and starts, only the providers whose app is installed", async () => {
  const { env, requests } = environment({ installed: ["/Applications/Claude.app"] });
  expect(offeredProviders(env)).toEqual(["claude"]);
  expect(await startVisibleSession({ provider: "codex", cwd: CWD, prompt: "p" }, env)).toMatchObject({ ok: false, error: { step: "not_installed" } });
  expect(requests).toEqual([]);
});
