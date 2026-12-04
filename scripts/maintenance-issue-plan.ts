#!/usr/bin/env bun
// Prints, without writing, every issue migration v281 changes in a ledger file,
// by project (issue 2115ad5). Point it at a backup copy, e.g. one taken with
// `mandible db backup`.
//
//   bun scripts/maintenance-issue-plan.ts <ledger.db> [--json]

import SqliteDatabase from "../src/sqlite.js";
import { formatMaintenanceIssueRepairPlan, planMaintenanceIssueRepair } from "../src/ledger/maintenance-issue-repair.js";

const args = process.argv.slice(2);
const json = args.includes("--json");
const [dbPath, ...rest] = args.filter((arg) => arg !== "--json");
if (!dbPath || rest.length > 0) {
  process.stderr.write("Usage: bun scripts/maintenance-issue-plan.ts <ledger.db> [--json]\n");
  process.exit(2);
}

const db = new SqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
try {
  const plan = planMaintenanceIssueRepair(db);
  process.stdout.write(`${json ? JSON.stringify(plan, null, 2) : formatMaintenanceIssueRepairPlan(plan)}\n`);
} finally {
  db.close();
}
