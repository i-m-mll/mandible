/**
 * What a logical artifact reference presents: its current text when it has
 * one, otherwise its latest recorded version. Reads here write nothing; the
 * durable references (citations, standing notes) record through
 * `recordArtifactCurrentVersion`.
 */
import { createHash } from "node:crypto";
import { artifactCurrentText, newestVersionWithContent, readArtifactTextAt, recordArtifactCurrentVersion, type ShownText,
  type RecordCurrentVersionResult } from "./artifact-current-text.js";
import { projectCanonicalArtifactRecord } from "./artifact-identity.js";
import { mediaTypeForPath } from "./artifact-media-type.js";
import type { ArtifactBlobRecord, ArtifactIdentityRecord, ArtifactIdentityResolution, ArtifactMaterializationTarget, ArtifactRecord,
  CanonicalArtifactVersionRecord } from "./contracts.js";
import type { Db } from "./db.js";
import { getArtifactBlob, getCanonicalArtifactVersion } from "./provider-artifacts.js";

export type ArtifactCurrentMaterial = {
  commit: string;
  blob: string;
  /** The newest version with the current text's content, or null while the current text is unrecorded. */
  version: CanonicalArtifactVersionRecord | null;
  /** The current text at the protected head; its id is the version's, or the logical artifact's while unrecorded. */
  target: ArtifactMaterializationTarget;
};

/** The logical artifact a reference names without pinning a version: `artifact:<id>`, or a series ref with no selector. */
export function unpinnedLogicalArtifact(resolution: ArtifactIdentityResolution): ArtifactIdentityRecord | null {
  if (resolution.status !== "resolved" || !resolution.logical_artifact) return null;
  return resolution.kind === "logical" || resolution.warnings.includes("series_latest_not_pinned") ? resolution.logical_artifact : null;
}

/** The current text a reference presents: an unpinned logical reference's, when its artifact has one. */
export function referencedCurrentMaterial(db: Db, resolution: ArtifactIdentityResolution):
  { logical: ArtifactIdentityRecord; current: ArtifactCurrentMaterial } | null {
  const logical = unpinnedLogicalArtifact(resolution);
  const current = logical && artifactCurrentMaterial(db, logical);
  return logical && current ? { logical, current } : null;
}

/** The current text of a logical artifact as material, or null when it has none. */
export function artifactCurrentMaterial(db: Db, logical: ArtifactIdentityRecord): ArtifactCurrentMaterial | null {
  const text = artifactCurrentText(db, logical.id);
  if (!text) return null;
  const bytes = readArtifactTextAt(db, { project_id: text.head.project_id, commit: text.head.commit, path: text.path });
  if (!bytes) return null;
  const contentHash = createHash("sha256").update(bytes).digest("hex");
  const version = newestVersionWithContent(db, logical.id, contentHash);
  const recordedBlob = version ? getArtifactBlob(db, version.blob_id) : null;
  const latest = logical.latest_version_id ? getCanonicalArtifactVersion(db, logical.latest_version_id) : null;
  const latestBlob = latest ? getArtifactBlob(db, latest.blob_id) : null;
  const blob: ArtifactBlobRecord = recordedBlob ?? {
    id: logical.id, algorithm: "sha256", content_hash: contentHash, storage_uri: null,
    media_type: latestBlob?.media_type ?? mediaTypeForPath(text.path), role: latestBlob?.role ?? null,
    size_bytes: bytes.byteLength, provider_id: null, manifest_id: null, metadata: {}, created_at: logical.updated_at,
  };
  return {
    commit: text.head.commit, blob: text.blob, version,
    target: {
      id: version?.id ?? logical.id, version_id: version?.id ?? null, blob,
      custody: { kind: "git", project_id: text.head.project_id, commit: text.head.commit, path: text.path, hash: contentHash },
      metadata: { ...blob.metadata, ...logical.metadata, ...version?.metadata },
    },
  };
}

/** The record a logical reference presents while its current text is unrecorded. */
export function currentArtifactRecord(logical: ArtifactIdentityRecord, current: ArtifactCurrentMaterial): ArtifactRecord {
  const { target } = current;
  if (target.custody.kind !== "git") throw new Error("Current text is always in Git custody");
  const { project_id, commit, path } = target.custody;
  return {
    ...projectCanonicalArtifactRecord(target.blob, logical), id: target.id, uri: `repo://${project_id}@${commit}/${path}`,
    custody_mode: "git", home_repo_id: project_id, repo_locator: { repo_id: project_id, path, commit }, availability: "present",
    reference: { canonical_blob_id: null, canonical_artifact_id: logical.id, canonical_version_id: null },
  };
}

/** Bind a logical reference to its current text: the shown pair, or the protected head when no viewer showed one. */
export function recordLogicalCurrentVersion(db: Db, logical: ArtifactIdentityRecord, shown?: ShownText):
  RecordCurrentVersionResult | null {
  if (shown) return recordArtifactCurrentVersion(db, logical.id, shown);
  const text = artifactCurrentText(db, logical.id);
  return text ? recordArtifactCurrentVersion(db, logical.id, { commit: text.head.commit, blob: text.blob }) : null;
}
