/**
 * The text a briefing presents: its artifact's current text when it has one,
 * otherwise its latest round. Every reader of `briefings.latest_round_id` that
 * means "this briefing's text" goes through here.
 */
import { artifactCurrentContents, type ArtifactCurrentContent } from "../artifact-current-text.js";
import type { Db } from "../db.js";

export type BriefingCurrent = ArtifactCurrentContent & {
  /** The newest round whose version has this text, or null when no round has recorded it. */
  round_id: string | null;
};

export type BriefingPresentedText =
  | { kind: "current"; current: BriefingCurrent }
  | { kind: "round"; round_id: string; artifact_version_id: string };

/** The newest round of the briefing whose version has these bytes. */
export function briefingRoundWithText(db: Db, briefingId: string, contentHash: string): string | null {
  const row = db.prepare(`SELECT r.id FROM briefing_rounds r JOIN artifact_version av ON av.id = r.artifact_version_id
    WHERE r.briefing_id = ? AND av.content_hash = ? ORDER BY r.ordinal DESC LIMIT 1`)
    .get(briefingId, contentHash) as { id: string } | undefined;
  return row?.id ?? null;
}

/** The presented text of each briefing, reading current texts in one batch per protected head. Briefings with neither are absent. */
export function briefingPresentedTexts(db: Db, briefingIds: readonly string[]): Map<string, BriefingPresentedText> {
  const select = db.prepare(`SELECT b.id, b.logical_artifact_id, r.id AS round_id, r.artifact_version_id
    FROM briefings b LEFT JOIN briefing_rounds r ON r.id = b.latest_round_id AND r.briefing_id = b.id WHERE b.id = ?`);
  const rows = briefingIds.flatMap(id => {
    const row = select.get(id) as { id: string; logical_artifact_id: string | null; round_id: string | null;
      artifact_version_id: string | null } | undefined;
    return row ? [row] : [];
  });
  const contents = artifactCurrentContents(db, rows.flatMap(row => row.logical_artifact_id ?? []));
  const presented = new Map<string, BriefingPresentedText>();
  for (const row of rows) {
    const content = row.logical_artifact_id ? contents.get(row.logical_artifact_id) : undefined;
    if (content) {
      presented.set(row.id, { kind: "current", current: { ...content,
        round_id: briefingRoundWithText(db, row.id, content.content_hash) } });
    } else if (row.round_id && row.artifact_version_id) {
      presented.set(row.id, { kind: "round", round_id: row.round_id, artifact_version_id: row.artifact_version_id });
    }
  }
  return presented;
}

export function briefingPresentedText(db: Db, briefingId: string): BriefingPresentedText | null {
  return briefingPresentedTexts(db, [briefingId]).get(briefingId) ?? null;
}
