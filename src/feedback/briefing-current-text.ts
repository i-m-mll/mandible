/**
 * The text a briefing presents: its artifact's current text when it has one,
 * otherwise its latest round. Every reader of `briefings.latest_round_id` that
 * means "this briefing's text" goes through here.
 */
import { createHash } from "node:crypto";
import { artifactCurrentText, readArtifactCurrentTexts, type ArtifactCurrentText } from "../artifact-current-text.js";
import type { Db } from "../db.js";

export type BriefingCurrent = {
  text: ArtifactCurrentText;
  bytes: Buffer;
  content_hash: string;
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
  const currents = new Map<string, ArtifactCurrentText>();
  for (const row of rows) {
    const current = row.logical_artifact_id && artifactCurrentText(db, row.logical_artifact_id);
    if (current) currents.set(row.id, current);
  }
  const heads = new Map<string, ArtifactCurrentText[]>();
  for (const text of currents.values()) {
    const key = `${text.head.project_id}\0${text.head.commit}`;
    heads.set(key, [...heads.get(key) ?? [], text]);
  }
  const bytes = new Map([...heads.values()].flatMap(texts => [...readArtifactCurrentTexts(db, texts)]));
  const presented = new Map<string, BriefingPresentedText>();
  for (const row of rows) {
    const text = currents.get(row.id);
    if (text) {
      const textBytes = bytes.get(text.artifact_id);
      if (!textBytes) throw new Error(`current text of artifact ${text.artifact_id} is unreadable at ${text.head.commit}`);
      const content_hash = createHash("sha256").update(textBytes).digest("hex");
      presented.set(row.id, { kind: "current", current: { text, bytes: textBytes, content_hash,
        round_id: briefingRoundWithText(db, row.id, content_hash) } });
    } else if (row.round_id && row.artifact_version_id) {
      presented.set(row.id, { kind: "round", round_id: row.round_id, artifact_version_id: row.artifact_version_id });
    }
  }
  return presented;
}

export function briefingPresentedText(db: Db, briefingId: string): BriefingPresentedText | null {
  return briefingPresentedTexts(db, [briefingId]).get(briefingId) ?? null;
}
