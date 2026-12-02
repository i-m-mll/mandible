/** @vitest-environment node */
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { commitMessageRequirement } from "../src/request-change-message.js";
import { runCli, scratchDir } from "./helpers/cli-process.js";

const VALID = [
  "Fix the parser",
  "Fix the parser\n\nThe body explains why.\nIt may run on.",
  "\n  \nFix the parser  \n\n\n\nBody after cleanup.\n\n",
  "é".repeat(72),
];
const REFUSED = [
  "",
  "  \n\t\n",
  "Fix the parser\nwith the body run into the subject",
  "é".repeat(73),
  `${"x".repeat(73)}\n\nBody.`,
];

it("the CLI check and the daemon rule accept and refuse the same messages", async () => {
  const cases = [...VALID.map((message) => ({ message, valid: true })), ...REFUSED.map((message) => ({ message, valid: false }))];
  const results = await Promise.all(cases.map(({ message }) => runCli(["commit-message", "check", "-F", "-"], { input: message })));
  cases.forEach(({ message, valid }, index) => {
    const result = results[index]!;
    expect(commitMessageRequirement(message) === null, JSON.stringify(message)).toBe(valid);
    expect(result.status, `${JSON.stringify(message)}: ${result.stderr}`).toBe(valid ? 0 : 1);
    if (!valid) expect(result.stderr).toContain(commitMessageRequirement(message)!);
  });
});

it("takes the message from -m or a file, and refuses usage errors with exit 2", async () => {
  const file = path.join(scratchDir("commit-message"), "message.txt");
  fs.writeFileSync(file, "Subject\nrun-on body\n");
  const [inline, fromFile, missing, none] = await Promise.all([
    runCli(["commit-message", "check", "-m", "Subject\n\nBody."]),
    runCli(["commit-message", "check", "-F", file]),
    runCli(["commit-message", "check", "-F", `${file}.absent`]),
    runCli(["commit-message", "check"]),
  ]);
  expect(inline.status, inline.stderr).toBe(0);
  expect(fromFile.status).toBe(1);
  expect(missing.status).toBe(2);
  expect(none.status).toBe(2);
});
