import type { DiffFilePair, RequestChangeReport } from "./contracts.js";
import { narrativeChangeProblems, requestNarrativeChanges } from "./feedback/request-narrative.js";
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
