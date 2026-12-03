// @vitest-environment node
import { expect, it } from "vitest";
import { REQUEST_SNAPSHOT_SHAPE } from "../src/request-snapshot.js";
import { createMigratedDb } from "./helpers/request-queue-fixtures.js";

// Every lifecycle revision hashes a snapshot of these fields. A column that
// joins `requests` or `request_actions` needs a deliberate decision
// in src/request-snapshot.ts: a new shape that serializes the column only
// when it is set, or a migration that appends a canonical revision for every
// request. Otherwise existing revisions either stop verifying or never see it.
it("snapshots every request and action column", () => {
  const db = createMigratedDb();
  const columns = (table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name);
  expect(columns("requests")).toEqual(REQUEST_SNAPSHOT_SHAPE.request);
  expect(columns("request_actions")).toEqual(REQUEST_SNAPSHOT_SHAPE.actions);
  db.close();
});
