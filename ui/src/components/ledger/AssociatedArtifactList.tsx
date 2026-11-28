import { artifactLinkBadgeLabel } from '../../lib/format';
import type { LedgerIssueDetailArtifactLink, LedgerIssueDetailAssociatedArtifact } from '../../api';
import {
  artifactDetailHref,
  compactArtifactBlobRef,
  compactArtifactRef,
  displayResourceRef,
  resourceRefHref,
  versionDetailHref,
} from '../../resource-refs';

/** An issue's associated artifacts, one row per reference or link to each. */
export function AssociatedArtifactList({
  artifacts,
}: {
  artifacts: LedgerIssueDetailAssociatedArtifact[];
}): JSX.Element {
  return (
    <div className="ledger-evidence-list">
      {artifacts.flatMap((artifact) => {
        const rows: Array<{ key: string; link: LedgerIssueDetailArtifactLink | null; authoredRef: string | null }> = [
          ...artifact.refs.map((ref) => ({ key: `ref:${ref}`, link: null, authoredRef: ref })),
          ...artifact.links.map((link) => ({ key: `link:${link.id}`, link, authoredRef: null })),
        ];
        if (rows.length === 0) rows.push({ key: 'artifact', link: null, authoredRef: null });
        return rows.map(({ key, link, authoredRef }) => (
          <a
            key={`${artifact.id}:${key}`}
            className="ledger-evidence-row"
            href={artifactLinkHref(artifact, link, authoredRef)}
            title={artifact.uri}
          >
            <span>{artifactSourceLabel(link, authoredRef)}</span>
            <strong>{artifactTitle(artifact)}</strong>
            <span className="ledger-evidence-row__meta">
              {link && <ArtifactLinkBadge link={link} />}
              <code>{artifactTypedRef(artifact, link, authoredRef)}</code>
              {artifactMetaLabel(artifact) && <span>{artifactMetaLabel(artifact)}</span>}
            </span>
          </a>
        ));
      })}
    </div>
  );
}

function ArtifactLinkBadge({ link }: { link: LedgerIssueDetailArtifactLink }): JSX.Element {
  const kind = link.link_kind === 'living' ? 'living' : 'pinned';
  return (
    <span className={`type-badge type-badge--sm artifact-link-badge artifact-link-badge--${kind}`}>
      {artifactLinkBadgeLabel(link)}
    </span>
  );
}

function artifactLinkHref(
  artifact: LedgerIssueDetailAssociatedArtifact,
  link: LedgerIssueDetailArtifactLink | null,
  authoredRef: string | null,
): string | undefined {
  if (authoredRef) return resourceRefHref(authoredRef);
  if (!link) return artifact.ref ? resourceRefHref(artifact.ref) : artifactDetailHref(artifact.id);
  if (link.target_id) return resourceRefHref(link.target_id);

  const seriesRef = link.series_ref
    ? logicalArtifactRefFromSeriesId(link.series_ref)
    : link.series_id
      ? logicalArtifactRefFromSeriesId(link.series_id)
      : null;
  if (link.link_kind === 'living') {
    return artifactDetailHref(seriesRef ?? artifact.id);
  }

  return seriesRef && typeof link.resolved_version_no === 'number'
    ? versionDetailHref(seriesRef, link.resolved_version_no)
    : artifactDetailHref(artifact.id);
}

function logicalArtifactRefFromSeriesId(ref: string): string {
  const trimmed = ref.trim();
  if (/^artifact-series:/i.test(trimmed)) return trimmed;
  return `artifact-series:${trimmed.replace(/^artifact:/i, '')}`;
}

function artifactSourceLabel(
  link: LedgerIssueDetailArtifactLink | null,
  authoredRef: string | null,
): string {
  if (authoredRef) return 'referenced';
  if (link) return link.link_type.replace(/_/g, ' ');
  return 'referenced';
}

function artifactTitle(artifact: LedgerIssueDetailAssociatedArtifact): string {
  return artifact.title
    || artifact.logical_name
    || artifactFileLabel(artifact.uri)
    || displayResourceRef(artifact.uri)
    || compactArtifactBlobRef(`artifact-blob:${artifact.content_hash}`);
}

function artifactTypedRef(
  artifact: LedgerIssueDetailAssociatedArtifact,
  link: LedgerIssueDetailArtifactLink | null,
  authoredRef: string | null,
): string {
  if (authoredRef) return displayResourceRef(authoredRef);
  if (link?.target_id) return displayResourceRef(link.target_id);
  if (link?.link_kind === 'living') {
    const seriesRef = link.series_ref ?? link.series_id;
    if (seriesRef) return displayResourceRef(seriesRef);
  }
  if (link?.series_ref && typeof link.resolved_version_no === 'number') {
    return `${displayResourceRef(link.series_ref)}@${link.resolved_version_no}`;
  }
  if (artifact.ref) return displayResourceRef(artifact.ref);
  return compactArtifactRef(artifact.id);
}

function artifactMetaLabel(artifact: LedgerIssueDetailAssociatedArtifact): string {
  return [
    artifact.role,
    artifact.media_type,
    artifact.provider_id,
    artifact.availability === 'unchecked' ? null : artifact.availability,
  ].filter(Boolean).join(' · ');
}

function artifactFileLabel(uri: string): string {
  if (!uri.startsWith('file://')) return '';
  const pathname = uri.slice('file://'.length);
  const basename = pathname.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
  return basename && !/^[0-9a-f]{64}$/i.test(basename) ? basename : '';
}
