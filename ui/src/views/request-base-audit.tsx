import { useId, useState } from 'react';
import { summarizeBaseAuditFindings, type ProtectedBaseAudit, type ProtectedBaseAuditCommit } from '../../../src/contracts';
import { exhausted } from '../../../src/exhaustive';
import { Icon } from '../components/icons/Icon';
import { DetailPaneIconAction } from '../components/shared/DetailPaneIconAction';
import { DetailPaneModal } from '../components/shared/DetailPaneModal';
import { DetailPaneNotice } from '../components/shared/DetailPaneNotice';
import { displayResourceRef, resourceRefHref } from '../resource-refs';

function RequestRef({ id }: { id: string }): JSX.Element {
  const ref = `request:${id}`;
  return (
    <span className="resource-ref" data-resource-ref={ref} data-resource-kind="request">
      <a className="artifact-xref resource-ref__link" href={resourceRefHref(ref)}>{displayResourceRef(ref)}</a>
    </span>
  );
}

function CommitKind({ commit }: { commit: ProtectedBaseAuditCommit }): JSX.Element {
  switch (commit.kind) {
    case 'unapproved_merge': return <>Mandible merge without an approval <RequestRef id={commit.request_id} /></>;
    case 'known_signer': return <>Signed by {commit.signer}, not an operator key</>;
    case 'unknown_signer': return <>Signed by an unknown key <code>{commit.fingerprint}</code></>;
    case 'invalid_signature': return <>Invalid signature</>;
    case 'unsigned': return <>Unsigned</>;
    default: return exhausted(commit, <>Unrecognized</>);
  }
}

/** The protected-base audit's warning on a pending request: counts by kind, with the commits in a dialog. */
export function RequestBaseAuditNotice({ audit, baseBranch }: { audit: ProtectedBaseAudit; baseBranch: string | undefined }): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  if (audit.status === 'error') {
    return <DetailPaneNotice severity="warning" density="compact" source="request.base-audit" title="Base history check failed">{audit.error}</DetailPaneNotice>;
  }
  if (audit.status !== 'unexpected') return null;
  const title = `Unexpected history on ${baseBranch ?? 'the base'}`;
  const truncation = audit.truncated ? `Only the newest ${audit.checked_commits} commits were checked.` : null;
  return (
    <>
      <DetailPaneNotice severity="warning" density="compact" source="request.base-audit" title={title}
        actions={<DetailPaneIconAction label="Show commits" onClick={() => setOpen(true)}><Icon name="logs" size={14} /></DetailPaneIconAction>}>
        {summarizeBaseAuditFindings(audit)}{truncation && `. ${truncation}`}
      </DetailPaneNotice>
      <DetailPaneModal open={open} onClose={() => setOpen(false)} titleId={titleId} title={title} closeLabel="Close commits"
        panelClassName="request-base-audit__panel">
        <ul className="request-base-audit__commits">
          {audit.unexpected.map((commit) => (
            <li key={commit.sha}>
              <code>{commit.sha.slice(0, 10)}</code>
              <span className="request-base-audit__subject">{commit.subject}</span>
              <span className="request-base-audit__kind"><CommitKind commit={commit} /></span>
            </li>
          ))}
          {audit.missing_merges.map((merge) => (
            <li key={merge.sha}>
              <code>{merge.sha.slice(0, 10)}</code>
              <span className="request-base-audit__subject" />
              <span className="request-base-audit__kind">Mandible merge missing from the branch <RequestRef id={merge.request_id} /></span>
            </li>
          ))}
        </ul>
        {truncation && <p className="request-base-audit__truncation">{truncation}</p>}
      </DetailPaneModal>
    </>
  );
}
