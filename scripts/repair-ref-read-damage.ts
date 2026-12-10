#!/usr/bin/env bun
// Repairs the damage of the lossy Git ref reads of issue 543ec2d.
//
//   bun scripts/repair-ref-read-damage.ts [--from <iso>] [--to <iso>] [--db <path>] [--apply] [--json]
//
// Within the window it finds:
// - work units the reconciler abandoned (a system `state`-only change to
//   `abandoned`, with no later change) whose branch still exists in a checkout of
//   their repository. `--apply` returns them to `committed`, unless another open or
//   committed unit now holds the same branch.
// - merge requests returned as head-deleted whose head branch is still at the
//   reviewed head, each with its successor. These are listed only: a returned
//   request is restored by resubmission, which its custodian does.
//
// The default is a dry run, which opens the ledger read-only. Take
// `mandible db backup ref-read-repair` before `--apply`.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import SqliteDatabase from "../src/sqlite.ts";
import { resolveLedgerDbPath } from "../src/db-read.js";
import { setDb, type Db } from "../src/db.js";
import { systemAction } from "../src/identity/resolver.js";
import { withLedgerMutationActor } from "../src/ledger/mutation-history.js";
import { checkoutRootsForRef } from "../src/repo-identity.js";
import { mutateWorkUnit } from "../src/work-unit-history.js";

const { values: args } = parseArgs({
  options: {
    from: { type: "string", default: "2026-12-10T04:40:00Z" },
    to: { type: "string", default: "2026-12-10T05:00:00Z" },
    db: { type: "string" },
    apply: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  },
});
const from = Date.parse(args.from!);
const to = Date.parse(args.to!);
if (Number.isNaN(from) || Number.isNaN(to) || from >= to) throw new Error("--from and --to must be ISO times with from < to");

type UnitFinding = {
  id: string; issue_id: string; repo_id: string; branch: string; abandoned_at: string;
  verdict: "restore" | "restored" | "branch gone" | "changed since" | "branch held by another unit";
  branch_commit: string | null; root: string | null; held_by?: string;
};
type Successor = { id: string; status: string; merge_head_sha: string | null };
type RequestFinding = {
  id: string; repo: string | null; head_branch: string; reviewed_head: string; returned_at: string; status: string;
  /** Why the return was false: the branch is still at the reviewed head, or a later submission found it there. */
  evidence: "branch at reviewed head" | "successor submitted at reviewed head" | "unconfirmed";
  /** The resubmissions that followed, oldest first. */
  successors: Successor[];
};

function branchCommit(root: string, branch: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], { cwd: root, encoding: "utf8" }).trim() || null;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return null;
    throw error;
  }
}

function findBranch(db: Db, repoRef: string, branch: string): { root: string; commit: string } | null {
  for (const root of checkoutRootsForRef(db, repoRef).filter(root => path.isAbsolute(root) && fs.existsSync(root))) {
    const commit = branchCommit(root, branch);
    if (commit) return { root, commit };
  }
  return null;
}

const iso = (ms: number) => new Date(ms).toISOString();

function abandonedUnits(db: Db): UnitFinding[] {
  const rows = db.prepare(
    `SELECT e.entity_id AS id, e.occurred_at, wu.issue_id, wu.repo_id, wu.branch, wu.state,
            (SELECT COUNT(*) FROM ledger_events later WHERE later.entity_type = 'work_unit'
               AND later.entity_id = e.entity_id AND later.occurred_at > e.occurred_at) AS later_events
       FROM ledger_events e JOIN work_units wu ON wu.id = e.entity_id
      WHERE e.entity_type = 'work_unit' AND e.event_type = 'work_unit.updated'
        AND e.source = 'work_unit' AND e.actor_id IS NULL AND e.evidence_method IS NULL
        AND json_extract(e.payload_json, '$.changed_fields') = json_array('state')
        AND e.occurred_at >= ? AND e.occurred_at < ?
        AND wu.branch IS NOT NULL
      ORDER BY e.occurred_at, e.entity_id`,
  ).all(from, to) as Array<{ id: string; occurred_at: number; issue_id: string; repo_id: string; branch: string; state: string; later_events: number }>;
  return rows.map(row => {
    const base = { id: row.id, issue_id: row.issue_id, repo_id: row.repo_id, branch: row.branch, abandoned_at: iso(row.occurred_at) };
    const found = findBranch(db, row.repo_id, row.branch);
    const located = { branch_commit: found?.commit ?? null, root: found?.root ?? null };
    const repaired = db.prepare(`SELECT 1 FROM ledger_events WHERE entity_type = 'work_unit' AND entity_id = ?
      AND json_extract(payload_json, '$.repair') = '543ec2d'`).get(row.id);
    if (repaired) return { ...base, ...located, verdict: "restored" as const };
    if (row.later_events > 0 || row.state !== "abandoned") return { ...base, ...located, verdict: "changed since" as const };
    if (!found) return { ...base, ...located, verdict: "branch gone" as const };
    const holder = db.prepare(
      "SELECT id FROM work_units WHERE repo_id = ? AND branch = ? AND id <> ? AND state IN ('open', 'committed') LIMIT 1",
    ).get(row.repo_id, row.branch, row.id) as { id: string } | undefined;
    if (holder) return { ...base, ...located, verdict: "branch held by another unit" as const, held_by: holder.id };
    return { ...base, ...located, verdict: "restore" as const };
  });
}

function returnedRequests(db: Db): RequestFinding[] {
  const rows = db.prepare(
    `SELECT r.id, r.repo, r.cwd, r.head_branch, r.status, r.created_at, r.superseded_by_request_id,
            e.head_moved_from_sha AS reviewed_head, e.occurred_at
       FROM request_lifecycle_events e JOIN requests r ON r.id = e.request_id
      WHERE e.event_type = 'returned' AND e.head_moved_from_sha IS NOT NULL AND e.head_moved_to_sha IS NULL
        AND e.occurred_at >= ? AND e.occurred_at < ?
      ORDER BY e.occurred_at, r.id`,
  ).all(from, to) as Array<{ id: string; repo: string | null; cwd: string | null; head_branch: string; status: string; created_at: number;
    superseded_by_request_id: string | null; reviewed_head: string; occurred_at: number }>;
  const byId = db.prepare("SELECT id, status, merge_head_sha, superseded_by_request_id FROM requests WHERE id = ?");
  const later = db.prepare(`SELECT id, status, merge_head_sha, superseded_by_request_id FROM requests WHERE type = 'merge'
    AND head_branch = ? AND cwd IS ? AND created_at > ? ORDER BY created_at LIMIT 1`);
  return rows.map(row => {
    const successors: Successor[] = [];
    let next = (row.superseded_by_request_id ? byId.get(row.superseded_by_request_id) : later.get(row.head_branch, row.cwd, row.created_at)) as
      (Successor & { superseded_by_request_id: string | null }) | undefined;
    while (next) {
      successors.push({ id: next.id, status: next.status, merge_head_sha: next.merge_head_sha });
      next = next.superseded_by_request_id ? byId.get(next.superseded_by_request_id) as typeof next : undefined;
    }
    const head = row.cwd && fs.existsSync(row.cwd) ? branchCommit(row.cwd, row.head_branch) : null;
    const evidence = head === row.reviewed_head ? "branch at reviewed head" as const
      : successors[0]?.merge_head_sha === row.reviewed_head ? "successor submitted at reviewed head" as const : "unconfirmed" as const;
    return { id: row.id, repo: row.repo, head_branch: row.head_branch, reviewed_head: row.reviewed_head, returned_at: iso(row.occurred_at),
      status: row.status, evidence, successors };
  });
}

const dbPath = args.db ?? resolveLedgerDbPath();
const db = (args.apply
  ? new SqliteDatabase(dbPath, { fileMustExist: true, timeout: 5000 })
  : new SqliteDatabase(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 })) as unknown as Db;
try {
  if (!args.apply) db.pragma("query_only = 1");
  setDb(db);
  const units = abandonedUnits(db);
  const requests = returnedRequests(db);
  if (args.apply) {
    const restore = db.prepare("UPDATE work_units SET state = 'committed' WHERE id = ? AND state = 'abandoned'");
    withLedgerMutationActor({ actor_type: "system", actor_id: "ref-read-repair", attribution: systemAction() }, () => db.transaction(() => {
      for (const unit of units) {
        if (unit.verdict !== "restore") continue;
        if (mutateWorkUnit(db, unit.id, () => restore.run(unit.id), undefined, { repair: "543ec2d" }).changes === 1) unit.verdict = "restored";
      }
    })());
  }
  const report = { database: dbPath, window: { from: iso(from), to: iso(to) }, mode: args.apply ? "apply" : "dry-run", work_units: units, requests };
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const counts = Object.entries(Object.groupBy(units, unit => unit.verdict)).map(([verdict, list]) => `${verdict} ${list!.length}`).join(", ");
    process.stdout.write(`${report.mode} on ${dbPath}, ${report.window.from} to ${report.window.to}\n\nwork units: ${counts || "none"}\n`);
    for (const unit of units) {
      process.stdout.write(`  ${unit.verdict.padEnd(27)} ${unit.id.slice(0, 8)} ${unit.repo_id} ${unit.branch} ${unit.branch_commit?.slice(0, 9) ?? "-"}${unit.held_by ? ` (held by ${unit.held_by.slice(0, 8)})` : ""}\n`);
    }
    process.stdout.write(`\nrequests returned as head-deleted: ${requests.length}\n`);
    for (const request of requests) {
      const chain = request.successors.length
        ? request.successors.map(next => `${next.id.slice(0, 8)} ${next.status} @${next.merge_head_sha?.slice(0, 9)}`).join(" -> ")
        : "no successor";
      process.stdout.write(`  ${request.id.slice(0, 8)} ${request.repo} ${request.head_branch} @${request.reviewed_head.slice(0, 9)} ${request.status}; ${request.evidence}; ${chain}\n`);
    }
  }
} finally {
  db.close();
}
