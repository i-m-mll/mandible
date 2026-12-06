import { expect, it } from "vitest";
import { narrativeChangeProblems, narrativeHunks, resolveNarrativeChange } from "../src/feedback/request-narrative.js";

const before = "Keep.\n\nOld rule.\n\nMiddle.\n";
const after = "Keep.\n\nNew rule.\n\nMiddle.\n\nAdded rule.\n";
const hunks = narrativeHunks(before, after)!;

it("shows every hunk a quote overlaps, with the text between them", () => {
  const resolution = resolveNarrativeChange(after, "New rule.\n\nMiddle.\n\nAdded rule.", hunks);
  if (resolution.kind !== "hunks") throw new Error(resolution.kind);
  expect(resolution.hunks).toHaveLength(2);
  expect(after.slice(resolution.section.after.start, resolution.section.after.end)).toBe("New rule.\n\nMiddle.\n\nAdded rule.\n");
  expect(before.slice(resolution.section.before.start, resolution.section.before.end)).toBe("Old rule.\n\nMiddle.\n");
});

it("names each change directive that shows nothing", () => {
  const narrative = [
    "Why.",
    ':::change{path="rules.md"}\nNew rule.\n\nMiddle.\n\nAdded rule.\n:::',
    ':::change{path="rules.md"}\nKeep.\n:::',
    ':::change{path="rules.md"}\nrule\n:::',
    "",
  ].join("\n\n");
  const problems = narrativeChangeProblems(narrative, [{ old_path: "rules.md", new_path: "rules.md" }],
    () => ({ kind: "text", before: { name: "rules.md", contents: before }, after: { name: "rules.md", contents: after } }));
  expect(problems).toEqual([
    'Narrative line 11, :::change{path="rules.md"}: its quote covers no changed line.',
    'Narrative line 15, :::change{path="rules.md"}: its quote does not occur exactly once in the proposed file.',
  ]);
});
