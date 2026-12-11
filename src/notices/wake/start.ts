import fs from "node:fs";
import { CodexAppServerClient } from "../../conversation-control/codex-app-server-client.js";
import type { ThreadStartParams } from "../../conversation-control/generated/codex-app-server/index.js";
import { CODEX_APP_CLI, OPEN, failureText, queueAndWakeCodex } from "./codex.js";
import { DEFAULT_WAKE_ENVIRONMENT } from "./environment.js";
import type { Result, WakeEnvironment } from "./types.js";

/**
 * Visible session starters: how Mandible starts an ordinary session in a
 * provider's desktop app, with only a folder and a prompt. The session gets
 * the app's own default model, effort and permission mode.
 */

export const START_PROVIDERS = ["codex", "claude"] as const;
export type StartProvider = (typeof START_PROVIDERS)[number];

/** The Claude app truncates a link's prompt at about this many characters; a longer prompt is refused instead. */
export const CLAUDE_LINK_PROMPT_LIMIT = 14_000;

const CLAUDE_APP = "/Applications/Claude.app";

/** What proves each provider's app is installed. */
const INSTALLED: Readonly<Record<StartProvider, string>> = { codex: CODEX_APP_CLI, claude: CLAUDE_APP };

/** Codex: the thread exists and its first turn is queued. Claude: a new session is open with the prompt in its composer. */
export type StartedSession = { kind: "started"; session_id: string } | { kind: "composed" };

export type StartStep = "not_installed" | "prompt_too_long" | "app_server" | "thread_start" | "queue" | "wake" | "open";

/** The step that failed, and the thread already created when a later step failed. */
export type StartFailure = { step: StartStep; detail: string; session_id: string | null };

/** The part of a Codex app-server connection a start uses. */
export interface CodexThreadStarter {
  request(method: "thread/start", params: ThreadStartParams): Promise<unknown>;
  close(): Promise<unknown>;
}

export interface StarterEnvironment extends WakeEnvironment {
  exists(path: string): boolean;
  /** A short-lived app-server; rejects when it cannot start. */
  connectCodexAppServer(): Promise<CodexThreadStarter>;
}

export const DEFAULT_STARTER_ENVIRONMENT: StarterEnvironment = {
  ...DEFAULT_WAKE_ENVIRONMENT,
  exists: (path) => fs.existsSync(path),
  connectCodexAppServer: () => CodexAppServerClient.connect(),
};

/** The providers whose app is installed, in the order they are offered. */
export function offeredProviders(environment: StarterEnvironment = DEFAULT_STARTER_ENVIRONMENT): StartProvider[] {
  return START_PROVIDERS.filter((provider) => environment.exists(INSTALLED[provider]));
}

/** The documented link that opens a new Claude Code session with `prompt` in the composer, in `cwd`. */
export function claudeNewSessionLink(prompt: string, cwd: string): string {
  return `claude://code/new?q=${encodeURIComponent(prompt)}&folder=${encodeURIComponent(cwd)}`;
}

const fail = (step: StartStep, detail: string, session_id: string | null = null) =>
  ({ ok: false, error: { step, detail, session_id } }) as const;

const message = (thrown: unknown) => (thrown instanceof Error ? thrown.message : String(thrown));

async function startCodex(environment: StarterEnvironment, cwd: string, prompt: string): Promise<Result<StartedSession, StartFailure>> {
  let server: CodexThreadStarter;
  try {
    server = await environment.connectCodexAppServer();
  } catch (thrown) {
    return fail("app_server", message(thrown));
  }
  let threadId: unknown;
  try {
    const result = await server.request("thread/start", { cwd, threadSource: "user" });
    threadId = (result as { thread?: { id?: unknown } } | null)?.thread?.id;
  } catch (thrown) {
    return fail("thread_start", message(thrown));
  } finally {
    await server.close().catch(() => undefined);
  }
  if (typeof threadId !== "string" || !threadId) return fail("thread_start", "thread/start returned no thread id");
  const woken = await queueAndWakeCodex(environment, threadId, prompt);
  if (!woken.ok) return fail(woken.error.step, woken.error.detail, threadId);
  return { ok: true, value: { kind: "started", session_id: threadId } };
}

async function composeClaude(environment: StarterEnvironment, cwd: string, prompt: string): Promise<Result<StartedSession, StartFailure>> {
  const length = Array.from(prompt).length;
  if (length > CLAUDE_LINK_PROMPT_LIMIT) {
    return fail("prompt_too_long", `the prompt has ${length} characters; the Claude app takes at most ${CLAUDE_LINK_PROMPT_LIMIT}`);
  }
  const opened = await environment.run(OPEN, [claudeNewSessionLink(prompt, cwd)], { timeout_ms: 10_000 });
  if (opened.code !== 0) return fail("open", `open claude://code/new: ${failureText(opened)}`);
  return { ok: true, value: { kind: "composed" } };
}

/**
 * Starts an ordinary session in the provider's app, in `cwd`, whose first
 * prompt is `prompt`. Unlike a wake, a start may launch the app.
 */
export async function startVisibleSession(
  input: { provider: StartProvider; cwd: string; prompt: string },
  environment: StarterEnvironment = DEFAULT_STARTER_ENVIRONMENT,
): Promise<Result<StartedSession, StartFailure>> {
  if (!environment.exists(INSTALLED[input.provider])) return fail("not_installed", `${INSTALLED[input.provider]} does not exist`);
  return input.provider === "codex"
    ? startCodex(environment, input.cwd, input.prompt)
    : composeClaude(environment, input.cwd, input.prompt);
}

export type VisibleSessionStarter = typeof startVisibleSession;
