import type { DiffFilePair, RequestChangeReport } from "./contracts.js";
import { carryNarrativeQuotes, narrativeChangeProblems, requestNarrativeChanges } from "./feedback/request-narrative.js";
import { readGitFilePair } from "./git-change-review.js";

/** The narrative's `:::change` directives that would show no change against `report`, read from `repoRoot`. */
export async function requestNarrativeProblems(repoRoot: string, report: RequestChangeReport, narrative: string): Promise<string[]> {
  const indices = new Set(requestNarrativeChanges(narrative, report.files).map(({ index }) => index));
  const pairs = new Map<number, DiffFilePair | null>();
  await Promise.all([...indices].map(async index => {
    const file = report.files[index]!;
    if (file.additions === null || file.deletions === null) {
      pairs.set(index, { kind: "binary" });
      return;
    }
    const result = await readGitFilePair(repoRoot, report.comparison, file);
    pairs.set(index, result.ok ? result.file : null);
  }));
  return narrativeChangeProblems(narrative, report.files, index => pairs.get(index) ?? null);
}

/** The narrative with its quotes carried from `before`'s proposed text to `after`'s, read from `repoRoot`. */
export async function carryRequestNarrative(repoRoot: string, narrative: string, before: RequestChangeReport,
  after: RequestChangeReport): Promise<string> {
  const paths = new Set(requestNarrativeChanges(narrative, after.files).map(({ path }) => path));
  const texts = new Map<string, { before: string; after: string }>();
  await Promise.all([...paths].map(async path => {
    const [old, next] = await Promise.all([proposedText(repoRoot, before, path), proposedText(repoRoot, after, path)]);
    if (old !== null && next !== null) texts.set(path, { before: old, after: next });
  }));
  return carryNarrativeQuotes(narrative, after.files, path => texts.get(path) ?? null);
}

async function proposedText(repoRoot: string, report: RequestChangeReport, path: string): Promise<string | null> {
  const file = report.files.find(({ new_path }) => new_path === path);
  if (!file || file.additions === null || file.deletions === null) return null;
  const result = await readGitFilePair(repoRoot, report.comparison, file);
  return result.ok && result.file.kind === "text" ? result.file.after.contents : null;
}
