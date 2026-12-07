import { expect, it } from "vitest";
import { carryNarrativeQuotes, narrativeChangeProblems, narrativeHunks, requestNarrativeChanges, resolveNarrativeChange } from "../src/feedback/request-narrative.js";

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

it("carries quotes through an operator edit inside and beside them, so each still shows its change", () => {
  const base = "Intro.\n\n7. Propose prose changes to the user.\n\nSubmit the request, which submits it.\nTail.\n";
  const proposed = "Intro.\n\n7. Propose prose changes to the user rather than applying them.\n\nSubmit the merge request, which submits it.\nTail.\n";
  const edited = proposed.replace("Propose prose", "Propose only prose").replace("which submits it.", "which submits it. ");
  const files = [{ old_path: "rules.md", new_path: "rules.md" }];
  const narrative = [
    "Why item 7.",
    ':::change{path="rules.md"}\n7. Propose prose changes to the user rather than applying them.\n:::',
    "Why the request.",
    ':::change{path="rules.md"}\nSubmit the merge request, which submits it.\n:::',
    "",
  ].join("\n\n");
  const carried = carryNarrativeQuotes(narrative, files, () => ({ before: proposed, after: edited }));
  const quotes = requestNarrativeChanges(carried, files).map(({ quote }) => quote);
  expect(quotes).toEqual(["7. Propose only prose changes to the user rather than applying them.", "Submit the merge request, which submits it."]);
  const hunks = narrativeHunks(base, edited)!;
  expect(quotes.map(quote => resolveNarrativeChange(edited, quote, hunks).kind)).toEqual(["hunks", "hunks"]);
  expect(carried.replace(quotes[0]!, "")).toBe(narrative.replace("7. Propose prose changes to the user rather than applying them.", ""));
});
