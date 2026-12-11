import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { dispatchAgent, previewAgentDispatch } from "../src/agent-dispatch.js";
import { getDbPath } from "../src/db.js";
import { addProject } from "../src/ledger/project-registry.js";
import type { StartFailure, StartedSession, VisibleSessionStarter } from "../src/notices/wake/start.js";
import type { Result } from "../src/notices/wake/types.js";
import { closeOperationalIncident, getOperationalIncident, raiseDaemonIncident } from "../src/operational-incidents.js";
import { createLedgerIssue, createMigratedDbWithSeeds } from "./helpers/ledger-fixtures.js";

const THREAD = "01a20e41-e0ad-7f41-93e7-b60a33cf8bd7";

function starter(outcome: Result<StartedSession, StartFailure>) {
  const calls: Array<Parameters<VisibleSessionStarter>[0]> = [];
  const start: VisibleSessionStarter = async (input) => { calls.push(input); return outcome; };
  return { start, calls };
}

const queueFailed: Result<StartedSession, StartFailure> =
  { ok: false, error: { step: "queue", detail: "codex queue: exit 1: no such thread", session_id: THREAD } };

describe("agent dispatch", () => {
  afterEach(() => fs.rmSync(path.join(path.dirname(getDbPath()), "agent-dispatch"), { recursive: true, force: true }));

  it("hands the issue's briefing file to a new session and records the thread it started", async () => {
    const { db, seeds } = createMigratedDbWithSeeds({
      setGlobal: true, operator: { slug: "dispatcher", display_name: "Dispatcher" } });
    const project = addProject(db, { project_key: "dispatch", display_name: "Dispatch" });
    const issue = createLedgerIssue(db, { project_id: project.id, title: "Dispatch me" });
    const { start, calls } = starter({ ok: true, value: { kind: "started", session_id: THREAD } });
    try {
      const outcome = await dispatchAgent(db, {
        subject: { kind: "issue", issue_ref: issue.id },
        instruction: "Look into it.",
        actorUserId: seeds.operator!.id,
        provider: "codex",
      }, start);
      expect(outcome.event).toMatchObject({ status: "started", provider: "codex", session_id: THREAD, error: null });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ provider: "codex", cwd: outcome.plan.cwd });
      const promptPath = outcome.event.prompt_path!;
      expect(calls[0].prompt).toContain(promptPath);
      expect(fs.readFileSync(promptPath, "utf8")).toBe(outcome.plan.prompt);
    } finally {
      db.close();
    }
  });

  it("starts Claude unless told otherwise, and a composed session keeps the incident triaging", async () => {
    const { db, seeds } = createMigratedDbWithSeeds({
      setGlobal: true, operator: { slug: "dispatcher", display_name: "Dispatcher" } });
    const { incident_id: incidentId } = raiseDaemonIncident(db, { task: "dispatch-compose", exitClass: "config" });
    const { start, calls } = starter({ ok: true, value: { kind: "composed" } });
    try {
      const subject = { kind: "incident" as const, incident_id: incidentId };
      const plan = previewAgentDispatch(db, { subject, instruction: "Fix it.", actorUserId: seeds.operator!.id });
      const outcome = await dispatchAgent(db, {
        subject,
        instruction: "Fix it.",
        actorUserId: seeds.operator!.id,
        expectedPromptSha256: plan.prompt_sha256,
        expectedIncidentTelemetrySha256: plan.incident_telemetry_sha256!,
      }, start);
      expect(calls[0].provider).toBe("claude");
      expect(outcome.event).toMatchObject({ status: "composed", provider: "claude", session_id: null });
      expect(outcome.incident).toMatchObject({ remediation: "triaging" });
    } finally {
      db.close();
    }
  });

  it("returns an incident to no remediation when its start fails, recording the step and the thread", async () => {
    const { db, seeds } = createMigratedDbWithSeeds({
      setGlobal: true, operator: { slug: "dispatcher", display_name: "Dispatcher" } });
    const { incident_id: incidentId } = raiseDaemonIncident(db, { task: "dispatch-failure", exitClass: "config" });
    const { start } = starter(queueFailed);
    try {
      const subject = { kind: "incident" as const, incident_id: incidentId };
      const plan = previewAgentDispatch(db, { subject, instruction: "Fix it.", actorUserId: seeds.operator!.id });
      const outcome = await dispatchAgent(db, {
        subject,
        instruction: "Fix it.",
        actorUserId: seeds.operator!.id,
        provider: "codex",
        expectedPromptSha256: plan.prompt_sha256,
        expectedIncidentTelemetrySha256: plan.incident_telemetry_sha256!,
      }, start);
      expect(outcome.ok).toBe(false);
      expect(outcome.event).toMatchObject({ status: "failed", session_id: THREAD, error: "queue: codex queue: exit 1: no such thread" });
      expect(outcome.incident).toMatchObject({ remediation: "none", resolved: false });
    } finally {
      db.close();
    }
  });

  it("keeps an incident the operator closed while a failing dispatch was starting", async () => {
    const { db, seeds } = createMigratedDbWithSeeds({
      setGlobal: true, operator: { slug: "dispatcher", display_name: "Dispatcher" } });
    const { incident_id: incidentId } = raiseDaemonIncident(db, { task: "dispatch-race", exitClass: "config" });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const start: VisibleSessionStarter = async () => { entered(); await released; return queueFailed; };
    try {
      const subject = { kind: "incident" as const, incident_id: incidentId };
      const plan = previewAgentDispatch(db, { subject, instruction: "Fix it.", actorUserId: seeds.operator!.id });
      const dispatched = dispatchAgent(db, {
        subject,
        instruction: "Fix it.",
        actorUserId: seeds.operator!.id,
        expectedPromptSha256: plan.prompt_sha256,
        expectedIncidentTelemetrySha256: plan.incident_telemetry_sha256!,
      }, start);
      await started;
      const triaging = getOperationalIncident(db, incidentId);
      expect(triaging.remediation).toBe("triaging");
      closeOperationalIncident(db, incidentId, seeds.operator!.id, "Fixed by hand.", triaging.updated_at);
      release();

      const outcome = await dispatched;
      expect(outcome.event).toMatchObject({ status: "failed" });
      expect(outcome.incident).toEqual(getOperationalIncident(db, incidentId));
      expect(outcome.incident).toMatchObject({ remediation: "complete", operator_closed_by_user_id: seeds.operator!.id });
    } finally {
      db.close();
    }
  });
});
