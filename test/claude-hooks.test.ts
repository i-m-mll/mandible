import { SessionExecutionOutbox, SessionExecutionStore, applyExecutionEnvelope } from "../src/session-execution.js";
import { executionOutboxDir, executionOutboxRejectedDir, listExecutionOutbox, writeExecutionOutboxEntry } from "../src/session-execution-outbox.js";
// @vitest-environment node
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import {
  getUserClaudeIntegrationStatus,
  installUserClaudeIntegration,
  mergeMandibleClaudeHookSettings,
  uninstallUserClaudeIntegration,
} from "../src/claude-hook-settings.js";
import {
  getHookNotificationAttention,
  resetHookNotificationAttentionForTests,
} from "../src/claude-hook-attention.js";
import { ClaudeSdkTransport } from "../src/conversation-control/claude-sdk-transport.js";
import { setDb, type Db } from "../src/db.js";
import { listOperationalIncidents } from "../src/operational-incidents.js";
import { runCli, scratchDir } from "./helpers/cli-process.js";
import { waitUntilPasses } from "./helpers/wait-until.js";
import { migratedMemoryDb } from "./helpers/ledger-fixtures.js";
import { registerHookRoutes } from "../src/routes/hooks.js";
import { configureIngestionWorker, stopIngestionGracefully } from "../src/ingestion.js";
import { Router } from "../src/server.js";
import { SseManager, setSseManager } from "../src/sse.js";

let db: Db;
let router: Router;
let tempDir = "";

beforeEach(() => {
  tempDir = scratchDir("h");
  db = migratedMemoryDb();
  setDb(db);
  resetHookNotificationAttentionForTests();
  router = new Router();
  registerHookRoutes(router);
});

afterEach(() => {
  setSseManager(null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  db.close();
  resetHookNotificationAttentionForTests();
});

describe("execution observation boundaries", () => {
  it("maps only supported native events and protects parent and managed identities", async () => {
    const events = new SseManager();
    const emitted = vi.spyOn(events, "broadcast");
    setSseManager(events);
    const store = new SessionExecutionStore(db);
    const post = (body: Record<string, unknown>) => applyExecutionEnvelope(store, body, Date.now());
    const base = { provider: "claude", session_id: "native-1", hook_event_name: "StopFailure", error: "cloud_credential_error", error_details: "native details" };
    expect(post(base)).toMatchObject({ ok: true, value: { status: "applied", observation: { state: { kind: "failure", error: { type: "cloud_credential_error" } } } } });
    expect(post({ ...base, hook_event_name: "SessionStart", source: "compact" })).toMatchObject({ ok: true, value: { status: "applied", observation: { event: "SessionStart", state: { kind: "failure" } } } });
    expect(post({ ...base, agent_id: "subagent", hook_event_name: "Stop" })).toMatchObject({ ok: true, value: { status: "unchanged" } });
    for (const bad of [{ ...base, error: null }, { ...base, provider: "codex" }, { ...base, hook_event_name: "Interrupt" }, { ...base, hook_event_name: "SubagentStop" }]) {
      expect(post(bad).ok).toBe(false);
    }
    db.prepare(`INSERT INTO conversations (id, source, source_hash, source_mtime, title, started_at, block_count, session_id, created_at, updated_at)
      VALUES ('managed-conversation', 'claude_code', 'hash', 1, 'Managed', '2026-01-01', 0, 'native-1', '2026-01-01', '2026-01-01')`).run();
    db.prepare(`INSERT INTO conversation_control_state (conversation_id, provider, provider_session_id, generation, owner_kind, controller_state,
      controller_instance_id, adapter_id, last_authoritative_signal, turn_state, updated_at)
      VALUES ('managed-conversation', 'claude_code', 'native-1', 2, 'mandible', 'ready', 'controller-2', 'adapter', 1, 'none', 1)`).run();
    const managed = { provider: "claude" as const, provider_session_id: "native-1", source: "claude_sdk_hook" as const,
      controller_instance_id: "controller-2", controller_generation: 2, state: { kind: "working" as const }, event: "UserPromptSubmit", turn_id: null };
    expect(store.apply(managed).status).toBe("applied");
    expect(store.apply(managed).status).toBe("unchanged");
    expect(emitted.mock.calls.map(([event]) => event.type)).toEqual(["session:execution-updated", "session:execution-updated", "session:execution-updated"]);
    expect(emitted.mock.calls.at(-1)?.[0].data).toMatchObject({ provider: "claude", provider_session_id: "native-1", observation: { source: "claude_sdk_hook", controller_generation: 2 } });
    const authoritative = store.read("claude", "native-1");
    expect(post(base)).toEqual({ ok: true, value: { status: "handled_by_managed_observer", observation: authoritative } });
    expect(store.apply({ ...managed, controller_generation: 1, state: { kind: "stopped" } })).toEqual({ status: "stale_controller", observation: authoritative });
    expect(store.apply({ ...managed, controller_instance_id: "old-controller" }).status).toBe("stale_controller");
    expect(store.apply({ ...managed, provider_session_id: "different-native-id" }).status).toBe("stale_controller");
    expect((await router.invoke({ method: "GET", url: "/api/hooks/session-execution?provider=claude&session_id=native-1" })).body).toEqual({ observation: authoritative });
    expect(db.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  it.each(["claude", "codex"] as const)("queues %s observations without a daemon, then the daemon applies them in order", async (provider) => {
    const socket = path.join(tempDir, "instance.sock");
    const outboxDir = executionOutboxDir(socket);
    const binding = path.join(tempDir, "observer.json");
    fs.writeFileSync(binding, JSON.stringify({ controller_instance_id: "inherited-controller", provider_session_id: "unrelated-parent" }));
    const hookEnv = { ...process.env, MANDIBLE_BASE: "", MANDIBLE_SOCKET: socket, MANDIBLE_SESSION_ID: "unrelated-parent",
      MANDIBLE_EXECUTION_OBSERVER_ID: "inherited-controller", MANDIBLE_EXECUTION_OBSERVER_SESSION_FILE: binding };
    const hook = (payload: Record<string, unknown>) => runCli([path.resolve("hooks/session-execution.sh"), provider], {
      command: "bash", input: JSON.stringify(payload), env: hookEnv });

    // No daemon is listening on the socket: the hook still succeeds.
    expect(await hook({ session_id: "payload-native", hook_event_name: "UserPromptSubmit", prompt: "private prompt", transcript_path: "private path" }))
      .toEqual({ status: 0, stdout: "", stderr: "" });
    expect(await hook({ session_id: "payload-native", hook_event_name: "Stop", last_assistant_message: "private normal message" }))
      .toEqual({ status: 0, stdout: "", stderr: "" });
    // The managed controller's own session is observed by the controller, not the hook.
    expect(await hook({ session_id: "unrelated-parent", hook_event_name: "Stop" })).toEqual({ status: 0, stdout: "", stderr: "" });
    const queued = listExecutionOutbox(outboxDir).entries;
    expect(queued).toHaveLength(2);
    const bytes = queued.map((name) => fs.readFileSync(path.join(outboxDir, name), "utf8")).join("\n");
    expect(bytes).not.toContain("private");

    const logs: Array<[string, string, Record<string, unknown> | undefined]> = [];
    const outbox = new SessionExecutionOutbox(outboxDir, db, (level, message, details) => logs.push([level, message, details]));
    outbox.start();
    try {
      const store = new SessionExecutionStore(db);
      expect(store.read(provider, "payload-native")).toMatchObject({ event: "Stop", state: { kind: "stopped" } });
      expect(store.read(provider, "unrelated-parent")).toBeNull();
      expect(listExecutionOutbox(outboxDir).entries).toEqual([]);

      // A redelivered older entry neither regresses the session nor lingers.
      const stopped = store.read(provider, "payload-native");
      writeExecutionOutboxEntry(outboxDir, { observed_at: stopped!.observed_at - 1, envelope: { provider, session_id: "payload-native", hook_event_name: "UserPromptSubmit" } });
      // Entries that cannot be applied are set aside and logged as errors.
      fs.writeFileSync(path.join(outboxDir, `${"1".padStart(15, "0")}-1-00000000.json`), "{");
      writeExecutionOutboxEntry(outboxDir, { observed_at: Date.now(), envelope: { provider, session_id: "payload-native", hook_event_name: "PreToolUse" } });
      outbox.drain();
      expect(store.read(provider, "payload-native")).toEqual(stopped);
      expect(listExecutionOutbox(outboxDir).entries).toEqual([]);
      expect(fs.readdirSync(executionOutboxRejectedDir(outboxDir))).toHaveLength(2);
      expect(logs.filter(([level, message]) => level === "error" && message === "session_execution_outbox_rejected").map(([, , details]) => details?.error))
        .toEqual([expect.stringMatching(/^invalid_json/), "unsupported_execution_event"]);
      // Both are one failure class, so the ledger holds one operator-visible incident for them.
      expect(listOperationalIncidents(db, { status: "active", attention: "unacknowledged", executor: "mandible-daemon" }).incidents
        .map(({ task, condition }) => ({ task, condition }))).toEqual([{ task: "session-execution-outbox/invalid_entry", condition: "failed_permanent" }]);

      // A running daemon picks up new entries as they are published.
      expect((await hook({ session_id: "payload-native", hook_event_name: "UserPromptSubmit" })).status).toBe(0);
      await waitUntilPasses(() => expect(store.read(provider, "payload-native")?.state).toEqual({ kind: "working" }));
    } finally {
      outbox.stop();
    }
    expect(db.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  it("fails loudly when the observation cannot be queued", async () => {
    const blocked = path.join(tempDir, "blocked");
    fs.writeFileSync(blocked, "");
    const result = await runCli([path.resolve("hooks/session-execution.sh"), "claude"], {
      command: "bash", input: JSON.stringify({ session_id: "native", hook_event_name: "Stop" }),
      env: { MANDIBLE_SOCKET: path.join(blocked, "instance.sock"), MANDIBLE_EXECUTION_OBSERVER_ID: undefined },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("could not queue the observation");
  });
});

describe("Claude hook routes", () => {
  it("queues one transcript path for the worker and rate-limits a burst nudge", async () => {
    const transcriptPath = writeClaudeTranscript("claude-session-1");
    configureIngestionWorker(() => {}, () => {});
    try {
      // One instant for both nudges: the burst is defined by the clock, not by how long ingestion takes.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });

      const first = await router.invoke({
        method: "POST",
        url: "/api/hooks/ingest-nudge",
        body: { sessionRef: "claude-session-1", transcriptPath },
      });

      expect(first.status).toBe(202);
      expect(first.body).toMatchObject({
        ok: true,
        status: "queued",
        transcript_path: transcriptPath,
        session_ref: "claude-session-1",
      });

      const second = await router.invoke({
        method: "POST",
        url: "/api/hooks/ingest-nudge",
        body: { sessionRef: "claude-session-1", transcriptPath },
      });

      expect(second.status).toBe(202);
      expect(second.body).toMatchObject({ ok: true, status: "rate_limited" });
      vi.useRealTimers();
      await waitUntilPasses(() => expect(
        db.prepare(`SELECT c.session_id, p.path FROM conversations c
          JOIN conversation_current_paths p ON p.conversation_id = c.id WHERE p.path = ?`).get(transcriptPath),
      ).toEqual({ session_id: "claude-session-1", path: transcriptPath }));
    } finally {
      await stopIngestionGracefully();
    }
  });

  it("raises notification attention for a known provider session and skips unknown ones without failing", async () => {
    const unknown = await router.invoke({
      method: "POST",
      url: "/api/hooks/notification",
      body: { sessionRef: "missing-claude-session", message: "Permission needed" },
    });
    expect(unknown.status).toBe(202);
    expect(unknown.body).toMatchObject({ ok: true, attention: { ok: true, status: "unknown_session", session_id: null } });

    db.prepare(`
      INSERT INTO console_sessions (
        id, label, command, args_json, provider_session_id, cwd, env_json,
        cols, rows, status, auto_restart, is_operator, interaction_mode,
        created_at, updated_at, backend_type
      ) VALUES (
        'console-1', 'Claude', 'claude', '[]', 'claude-provider-1', ?, '{}',
        120, 30, 'running', 0, 0, 'both',
        1, 1, 'pty'
      )
    `).run(tempDir);

    const response = await router.invoke({
      method: "POST",
      url: "/api/hooks/notification",
      body: { sessionRef: "claude-provider-1", message: "Permission needed" },
    });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      ok: true,
      attention: {
        ok: true,
        status: "raised",
        session_id: "console-1",
      },
    });
    expect(getHookNotificationAttention("console-1")).toMatchObject({
      kind: "hook_notification",
      message: "Permission needed",
      provider_session_id: "claude-provider-1",
    });
  });

  it("persists latest statusline telemetry and nudges transcript ingestion", async () => {
    const transcriptPath = writeClaudeTranscript("claude-provider-telemetry");
    db.prepare(`
      INSERT INTO console_sessions (
        id, label, command, args_json, provider_session_id, cwd, env_json,
        cols, rows, status, auto_restart, is_operator, interaction_mode,
        created_at, updated_at, backend_type
      ) VALUES (
        'console-telemetry', 'Claude', 'claude', '[]', 'claude-provider-telemetry', ?, '{}',
        120, 30, 'running', 0, 0, 'both',
        1, 1, 'pty'
      )
    `).run(tempDir);

    const response = await router.invoke({
      method: "POST",
      url: "/api/hooks/statusline",
      body: {
        session_id: "claude-provider-telemetry",
        transcript_path: transcriptPath,
        model: { id: "claude-sonnet-4-5", display_name: "Sonnet 4.5" },
        context_window: {
          total_input_tokens: 72_000,
          total_output_tokens: 8_000,
          used_percentage: 37.5,
          context_window_size: 200000,
          current_usage: {
            input_tokens: 1000,
            output_tokens: 250,
            cache_creation_input_tokens: 300,
            cache_read_input_tokens: 400,
          },
        },
        rate_limits: {
          five_hour: { used_percentage: 12, resets_at: "2026-07-02T18:00:00Z" },
        },
      },
    });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      ok: true,
      telemetry: {
        telemetry_key: "console:console-telemetry",
        console_session_id: "console-telemetry",
        provider_session_id: "claude-provider-telemetry",
        model: "Sonnet 4.5",
        context_window: {
          total_input_tokens: 72_000,
          total_output_tokens: 8_000,
          used_percentage: 37.5,
          context_window_size: 200000,
          current_usage: {
            input_tokens: 1000,
            output_tokens: 250,
            cache_creation_input_tokens: 300,
            cache_read_input_tokens: 400,
          },
        },
      },
      ingest: {
        ok: true,
        transcript_path: transcriptPath,
      },
    });
    expect(db.prepare(`
      SELECT console_session_id, provider_session_id, model, context_used_percentage,
             context_input_tokens, context_output_tokens,
             context_cache_creation_input_tokens, context_cache_read_input_tokens,
             rate_limit_five_hour_used_percentage, rate_limit_seven_day_used_percentage
      FROM console_session_telemetry
      WHERE telemetry_key = 'console:console-telemetry'
    `).get()).toEqual({
      console_session_id: "console-telemetry",
      provider_session_id: "claude-provider-telemetry",
      model: "Sonnet 4.5",
      context_used_percentage: 37.5,
      context_input_tokens: 72_000,
      context_output_tokens: 8_000,
      context_cache_creation_input_tokens: 300,
      context_cache_read_input_tokens: 400,
      rate_limit_five_hour_used_percentage: 12,
      rate_limit_seven_day_used_percentage: null,
    });

    const roundTrip = await router.invoke({
      method: "GET",
      url: "/api/hooks/statusline?sessionRef=claude-provider-telemetry",
    });
    expect(roundTrip.body).toMatchObject({
      telemetry: {
        context_window: {
          total_input_tokens: 72_000,
          total_output_tokens: 8_000,
          current_usage: {
            input_tokens: 1000,
            output_tokens: 250,
            cache_creation_input_tokens: 300,
            cache_read_input_tokens: 400,
          },
        },
      },
    });
  });

  it("keys statusline telemetry for an unrecognized session by its provider ref", async () => {
    const response = await router.invoke({
      method: "POST",
      url: "/api/hooks/statusline?sessionRef=external-claude",
      body: { model: "Claude", context_window: { used_percentage: null } },
    });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      ok: true,
      telemetry: { telemetry_key: "provider:external-claude", console_session_id: null, provider_session_id: "external-claude" },
      ingest: { ok: true, status: "no_target" },
    });
  });
});

describe("Claude hook settings", () => {
  it("appends Mandible hooks after the user's own", () => {
    const merged = mergeMandibleClaudeHookSettings({
      theme: "dark",
      hooks: {
        PostToolUse: [
          {
            matcher: "Edit|Write",
            hooks: [{ type: "command", command: "npm run format", timeout: 5 }],
          },
        ],
      },
    }, "session-1") as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };

    expect(merged.theme).toBe("dark");
    expect(merged.hooks.PostToolUse).toHaveLength(2);
    expect(merged.hooks.PostToolUse[0].hooks[0].command).toBe("npm run format");
  });

  describe("existing PreToolUse handler", () => {
    const publicHook = '"${MANDIBLE_APP_PATH:-/Applications/Mandible.app}/Contents/Resources/bin/mandible" hook pre-tool-use';
    const chain = `"$HOME"/.dotfiles/bin/claude-hook-chain '"$HOME"/.dotfiles/bin/agent-bash-guard --claude' '${publicHook}'`;
    const withPreToolUse = (...commands: string[]) => ({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: commands.map((command) => ({ type: "command", command, timeout: 5 })) }] },
    });
    const preToolUseCommands = (settings: unknown) => (
      (settings as { hooks: { PreToolUse?: Array<{ hooks: Array<{ command: string }> }> } }).hooks.PreToolUse ?? []
    ).flatMap((entry) => entry.hooks.map((hook) => hook.command));

    const sdkHooks = async (cwd: string, sources?: readonly ("user" | "project" | "local")[]) => {
      let options: Options | undefined;
      const transport = new ClaudeSdkTransport({
        kind: "start", conversation_id: "c", generation: 1, controller_instance_id: "i", cwd,
        ...(sources ? { runtime_options: { setting_sources: [...sources] } } : {}),
      }, { startup: async (input) => { options = input.options; throw new Error("fixture startup stopped"); } });
      await expect(transport.start()).rejects.toThrow("fixture startup stopped");
      return options?.hooks ?? {};
    };

    it.each([
      chain,
      publicHook,
      "mandible hook pre-tool-use",
      "'/opt/My App/bin/mandible' 'hook' 'pre-tool-use'",
      String.raw`claude-hook-chain guard ''\''/opt/bin/mandible'\'' '\''hook'\'' '\''pre-tool-use'\'''`,
    ])("leaves PreToolUse alone for %s and still adds the other events", (command) => {
      const merged = mergeMandibleClaudeHookSettings(withPreToolUse(command), "s") as { hooks: Record<string, unknown[]> };

      expect(preToolUseCommands(merged)).toEqual([command]);
      expect(merged.hooks.Stop).toHaveLength(1);
      expect(merged.hooks.SubagentStart).toHaveLength(1);
    });

    it.each([
      "agent-bash-guard --claude",
      "mandible hook session-start",
      "not-mandible hook pre-tool-use",
      "mandible hook pre-tool-use-probe",
    ])("adds the managed PreToolUse beside %s", (command) => {
      const commands = preToolUseCommands(mergeMandibleClaudeHookSettings(withPreToolUse(command), "s"));

      expect(commands).toHaveLength(2);
      expect(commands[1]).toContain("MANDIBLE_MANAGED_CLAUDE_HOOK=1");
    });

    it("adds one managed PreToolUse to bare settings and removes it once a chain arrives", () => {
      const bare = mergeMandibleClaudeHookSettings({}, "s") as { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> } };
      expect(preToolUseCommands(bare)).toHaveLength(1);

      bare.hooks.PreToolUse.push(withPreToolUse(chain).hooks.PreToolUse[0]);
      expect(preToolUseCommands(mergeMandibleClaudeHookSettings(bare, "s"))).toEqual([chain]);
    });

    it.each([
      { name: "user settings", sources: undefined, file: "config/settings.json", omitted: true },
      { name: "project settings", sources: undefined, file: "project/.claude/settings.json", omitted: true },
      { name: "local settings", sources: undefined, file: "project/.claude/settings.local.json", omitted: true },
      { name: "user settings when only project and local load", sources: ["project", "local"] as const, file: "config/settings.json", omitted: false },
      { name: "project settings when only user loads", sources: ["user"] as const, file: "project/.claude/settings.json", omitted: false },
      { name: "project settings when no source loads", sources: [] as const, file: "project/.claude/settings.json", omitted: false },
    ])("gates the SDK PreToolUse callback on $name", async ({ sources, file, omitted }) => {
      vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(tempDir, "config"));
      const settingsFile = path.join(tempDir, file);
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, JSON.stringify(withPreToolUse(chain)), "utf8");
      const cwd = path.join(tempDir, "project");
      fs.mkdirSync(cwd, { recursive: true });

      expect(Object.keys(await sdkHooks(cwd, sources)).includes("PreToolUse")).toBe(!omitted);
    });

    it("keeps the SDK PreToolUse callback when loaded settings do not run the hook", async () => {
      vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(tempDir, "config"));
      fs.mkdirSync(path.join(tempDir, "config"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, "config", "settings.json"), JSON.stringify(withPreToolUse("agent-bash-guard --claude")), "utf8");

      expect(await sdkHooks(tempDir)).toHaveProperty("PreToolUse");
    });

    it("round-trips install, status, and uninstall around a chain", () => {
      const settingsPath = path.join(tempDir, ".claude", "settings.json");
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      const originalText = `${JSON.stringify(withPreToolUse(chain), null, 2)}\n`;
      fs.writeFileSync(settingsPath, originalText, "utf8");

      installUserClaudeIntegration({ settingsPath });
      expect(preToolUseCommands(JSON.parse(fs.readFileSync(settingsPath, "utf8")))).toEqual([chain]);
      expect(getUserClaudeIntegrationStatus({ settingsPath })).toMatchObject({ status: "installed", details: [] });

      expect(uninstallUserClaudeIntegration({ settingsPath }).status).toBe("uninstalled");
      expect(fs.readFileSync(settingsPath, "utf8")).toBe(originalText);
    });

    it("reports a missing PreToolUse hook when no handler runs it", () => {
      const settingsPath = path.join(tempDir, ".claude", "settings.json");
      installUserClaudeIntegration({ settingsPath });
      const installed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown> };
      installed.hooks.PreToolUse = withPreToolUse("agent-bash-guard --claude").hooks.PreToolUse;
      fs.writeFileSync(settingsPath, JSON.stringify(installed), "utf8");

      expect(getUserClaudeIntegrationStatus({ settingsPath })).toMatchObject({ status: "drifted", details: ["hook_missing:PreToolUse"] });
    });
  });

  it("installs, reports, and uninstalls user-level Claude integration idempotently", () => {
    const settingsPath = path.join(tempDir, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const original = {
      theme: "dark",
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [{ type: "command", command: "say done", timeout: 2 }],
          },
        ],
      },
      statusLine: { type: "command", command: "node ~/statusline.js --flag" },
    };
    const originalText = `${JSON.stringify(original, null, 2)}\n`;
    fs.writeFileSync(settingsPath, originalText, "utf8");

    const first = installUserClaudeIntegration({
      settingsPath,
      now: new Date("2026-07-02T12:00:00Z"),
    });
    const installedText = fs.readFileSync(settingsPath, "utf8");
    const second = installUserClaudeIntegration({ settingsPath });
    const installed = JSON.parse(installedText) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      statusLine: { command: string };
    };

    expect(first.status).toBe("installed");
    expect(first.backupPath).toContain(".mandible-backup-2026-07-02T12-00-00-000Z");
    expect(second.status).toBe("unchanged");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(installedText);
    expect(installed.hooks.Stop).toHaveLength(2);
    expect(installed.hooks.Stop[0].hooks[0].command).toBe("say done");
    expect(getUserClaudeIntegrationStatus({ settingsPath })).toMatchObject({
      status: "installed",
      chainedStatusLine: "node ~/statusline.js --flag",
    });

    expect(uninstallUserClaudeIntegration({ settingsPath }).status).toBe("uninstalled");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(originalText);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8"))).toEqual(original);
    expect(uninstallUserClaudeIntegration({ settingsPath }).status).toBe("absent");

    const freshPath = path.join(tempDir, ".claude", "new-settings.json");

    const fresh = installUserClaudeIntegration({ settingsPath: freshPath });
    const freshText = fs.readFileSync(freshPath, "utf8");

    expect(fresh).toMatchObject({ status: "installed", backupPath: null, chainedStatusLine: null });
    expect(installUserClaudeIntegration({ settingsPath: freshPath }).status).toBe("unchanged");
    expect(fs.readFileSync(freshPath, "utf8")).toBe(freshText);
  });
});

describe("Claude statusline relay script", () => {
  it("posts captured stdin and preserves chained user statusline output", async () => {
    const received: unknown[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        received.push({
          url: req.url,
          body: JSON.parse(body),
          managed: req.headers["x-mandible-managed-client"],
          provider: req.headers["x-mandible-ambient-provider"],
          providerSessionId: req.headers["x-mandible-ambient-provider-session-id"],
          managedApp: req.headers["x-mandible-managed-app"],
          managedSessionId: req.headers["x-mandible-managed-session-id"],
        });
        res.writeHead(202, { "Content-Type": "application/json", Connection: "close" });
        res.end("{\"ok\":true}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("unexpected server address");
      }
      const settings = mergeMandibleClaudeHookSettings({
        statusLine: { type: "command", command: "cat >/dev/null; printf chained-output" },
      }, "console-alias") as { statusLine: { command: string } };
      const input = JSON.stringify({
        session_id: "12345678-1234-4234-8234-123456789abc",
        model: { display_name: "Sonnet" },
        context_window: { used_percentage: 42 },
      });
      const stdout = await runScriptWithInput("sh", ["-c", settings.statusLine.command], input, {
        env: {
          ...process.env,
          MANDIBLE_BASE: `http://127.0.0.1:${address.port}`,
          MANDIBLE_SESSION_REF: "console-alias",
          MANDIBLE_MANAGED_APP: "claude",
          MANDIBLE_SESSION_ID: "wrapper-123",
          MANDIBLE_CHAINED_STATUSLINE: "cat >/dev/null; printf chained-output",
        },
      });

      expect(stdout).toBe("chained-output");
      const aliasOnlyInput = JSON.stringify({ session_id: "not-a-provider-uuid", model: "Sonnet" });
      await runScriptWithInput("sh", ["-c", settings.statusLine.command], aliasOnlyInput, {
        env: { ...process.env, MANDIBLE_BASE: `http://127.0.0.1:${address.port}`,
          MANDIBLE_SESSION_REF: "console-alias", MANDIBLE_MANAGED_APP: "claude",
          MANDIBLE_SESSION_ID: "wrapper-123" },
      });
      expect(received).toEqual([
        {
          url: "/api/hooks/statusline?sessionRef=console-alias",
          body: JSON.parse(input),
          managed: "1",
          provider: "claude",
          providerSessionId: "12345678-1234-4234-8234-123456789abc",
          managedApp: "claude",
          managedSessionId: "wrapper-123",
        },
        {
          url: "/api/hooks/statusline?sessionRef=console-alias",
          body: JSON.parse(aliasOnlyInput),
          managed: "1",
          provider: undefined,
          providerSessionId: undefined,
          managedApp: "claude",
          managedSessionId: "wrapper-123",
        },
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

function runScriptWithInput(
  command: string,
  args: string[],
  input: string,
  options: { env: NodeJS.ProcessEnv },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`script exited ${code}: ${stderr}`));
      }
    });
    child.stdin.end(input);
  });
}

function writeClaudeTranscript(sessionId: string): string {
  const dir = path.join(tempDir, ".claude", "projects", "-tmp-project");
  fs.mkdirSync(dir, { recursive: true });
  const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
  const rows = [
    {
      uuid: "u1",
      type: "user",
      timestamp: "2026-07-01T00:00:00.000Z",
      sessionId,
      cwd: tempDir,
      message: { role: "user", content: "Hello" },
    },
    {
      uuid: "a1",
      type: "assistant",
      timestamp: "2026-07-01T00:00:01.000Z",
      sessionId,
      cwd: tempDir,
      message: { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    },
  ];
  fs.writeFileSync(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
  return transcriptPath;
}
