import type { Db } from "../db.js";
import { artifactMaterializationTarget } from "../artifact-identity.js";
import { artifactReviewRangeKind, decodeArtifactUtf8, readArtifactBytesFull } from "../artifact-content.js";
import { getCanonicalArtifactVersion, resolveArtifactIdentity } from "../provider-artifacts.js";
import { listStandingNotes, standingNoteRecords, type StandingNoteSource } from "./standing-notes.js";
import type { ArtifactMaterializationTarget, CanonicalArtifactVersionRecord } from "../contracts.js";
import { referencedCurrentMaterial, unpinnedLogicalArtifact, type ArtifactCurrentMaterial } from "../artifact-current-surface.js";
import { artifactCurrentText, recordArtifactCurrentVersion, type RecordCurrentVersionError, type ShownText } from "../artifact-current-text.js";
import type { ReviewRangeKind } from "./review-types.js";
import { artifactReviewSource } from "./review-ranges.js";

/** What a standing-note reference shows: a version, or a logical artifact's unrecorded current text. */
export type StandingArtifactShown =
  | { kind: "version"; artifact_id: string; version: CanonicalArtifactVersionRecord }
  | { kind: "current"; artifact_id: string; current: ArtifactCurrentMaterial };

export function resolveStandingArtifact(db: Db, ref: string): StandingArtifactShown | null {
  const resolution = resolveArtifactIdentity(db, ref, "surface");
  if (resolution.status !== "resolved") return null;
  const presented = referencedCurrentMaterial(db, resolution);
  if (presented?.current.version) {
    return { kind: "version", artifact_id: presented.logical.id, version: presented.current.version };
  }
  if (presented) return { kind: "current", artifact_id: presented.logical.id, current: presented.current };
  const id = ("artifact_version" in resolution ? resolution.artifact_version?.id : undefined)
    ?? resolution.logical_artifact?.latest_version_id;
  const version = id ? getCanonicalArtifactVersion(db, id) : null;
  return version ? { kind: "version", artifact_id: version.artifact_id, version } : null;
}

export type StandingNoteVersionError =
  | { code: "shown_text_required"; message: string }
  | RecordCurrentVersionError;

/**
 * The version a new note binds to. A logical reference with a current text binds the text its viewer was shown,
 * recording it if needed.
 */
export function standingNoteVersion(db: Db, ref: string, shown: ShownText | null):
  { ok: true; value: CanonicalArtifactVersionRecord } | { ok: false; error: StandingNoteVersionError } | null {
  const resolution = resolveArtifactIdentity(db, ref, "surface");
  if (resolution.status !== "resolved") return null;
  const logical = unpinnedLogicalArtifact(resolution);
  if (logical && artifactCurrentText(db, logical.id)) {
    if (!shown) return { ok: false, error: { code: "shown_text_required", message: "The shown commit and blob are required" } };
    return recordArtifactCurrentVersion(db, logical.id, shown);
  }
  const target = resolveStandingArtifact(db, ref);
  return target?.kind === "version" ? { ok: true, value: target.version } : null;
}

function standingSource(db: Db, target: ArtifactMaterializationTarget): { source: string; rangeKind: ReviewRangeKind } | null {
  const rangeKind = artifactReviewRangeKind(target);
  if (!rangeKind) return null;
  const read = readArtifactBytesFull(db, target, Number.MAX_SAFE_INTEGER);
  const source = read.ok ? decodeArtifactUtf8(read.bytes) : null;
  return source === null ? null : { source, rangeKind };
}

export function artifactStandingNoteSource(db: Db, version: CanonicalArtifactVersionRecord): StandingNoteSource | null {
  const target = artifactMaterializationTarget(resolveArtifactIdentity(db, version.id, "strict-read"));
  const read = target.ok ? standingSource(db, target.value) : null;
  return read && {
    documentKey: version.artifact_id, reference: { kind: "artifact_version", artifact_version_id: version.id },
    order: version.version_no, source: artifactReviewSource(read.source), rangeKind: read.rangeKind,
  };
}

/** The current text follows every recorded version, so all notes anchor onto it. */
function currentOrder(db: Db, artifactId: string): number {
  const row = db.prepare("SELECT MAX(version_no) AS n FROM artifact_version WHERE artifact_id = ?").get(artifactId) as { n: number | null };
  return (row.n ?? 0) + 1;
}

export function standingArtifactNoteRecords(db: Db, shown: StandingArtifactShown) {
  return standingNoteRecords(db, shown.artifact_id, shown.kind === "version" ? shown.version.version_no : currentOrder(db, shown.artifact_id));
}

export function standingArtifactNoteTarget(db: Db, shown: StandingArtifactShown):
  Pick<StandingNoteSource, "documentKey" | "order" | "source" | "rangeKind"> | null {
  if (shown.kind === "version") return artifactStandingNoteSource(db, shown.version);
  const read = standingSource(db, shown.current.target);
  return read && { documentKey: shown.artifact_id, order: currentOrder(db, shown.artifact_id),
    source: artifactReviewSource(read.source), rangeKind: read.rangeKind };
}

export function readArtifactStandingNotes(db: Db,
  target: Pick<StandingNoteSource, "documentKey" | "order" | "source" | "rangeKind"> & Partial<StandingNoteSource>, actorUserId?: string) {
  return listStandingNotes(db, target, reference => {
    if (reference.kind !== "artifact_version") return null;
    const original = getCanonicalArtifactVersion(db, reference.artifact_version_id);
    return original ? artifactStandingNoteSource(db, original) : null;
  }, actorUserId);
}
