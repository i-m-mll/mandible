import { Icon } from '../icons/Icon';
import { type ReactNode, useState } from 'react';
import { appTip } from './AppHoverTips';
import { AgentProviderMark } from './OfficialProviderMark';
import type { AttributionReadProjection, ReadUserIdentity } from '../../api';
import type { StoredEvidenceMethod } from '../../../../src/users/types';

type DetailHeaderIdentityProps = {
  contextLabel?: string | null;
  shortId: string;
  copyValue: string;
  copyLabel?: string;
  className?: string;
  contextClassName?: string;
  shortIdClassName?: string;
  children?: ReactNode;
};

export function DetailHeaderIdentity({
  contextLabel,
  shortId,
  copyValue,
  copyLabel,
  className = 'detail-header-identity',
  contextClassName,
  shortIdClassName,
  children,
}: DetailHeaderIdentityProps): JSX.Element {
  return (
    <div className={className}>
      {contextLabel && <><span className={contextClassName}>{contextLabel}</span>{' '}</>}
      <code className={shortIdClassName}>{shortId}</code>
      <CopyButton value={copyValue} label={copyLabel ?? `Copy ${copyValue}`} />
      {children}
    </div>
  );
}

/**
 * How an identity's evidence shows: verified evidence as the seal, a claim quietly
 * (its evidence only in the name's hover tip), and an exception also in text.
 */
export type IdentityEvidence =
  | { kind: 'seal'; tip: string }
  | { kind: 'quiet'; tip: string }
  | { kind: 'exception'; label: string; tip: string };

function evidenceFor(method: StoredEvidenceMethod): IdentityEvidence {
  switch (method) {
    case 'api_token':
      return { kind: 'seal', tip: 'Verified by API token' };
    case 'credential_signature':
      return { kind: 'seal', tip: 'Verified by credential signature' };
    case 'hardware_presence':
      return { kind: 'seal', tip: 'Verified by hardware presence' };
    case 'delegated_lease':
      return { kind: 'seal', tip: 'Verified by a delegated signing lease' };
    case 'session_claim':
      return { kind: 'quiet', tip: 'Taken from the session binding, not verified' };
    case 'local_default':
      return { kind: 'quiet', tip: 'Attributed to the local operator by default, not verified' };
    case 'external_import':
      return { kind: 'quiet', tip: 'Imported from an external source, not verified' };
    case 'system_internal':
      return { kind: 'quiet', tip: 'Written by Mandible itself' };
  }
}

export function IdentityEvidenceMark({ evidence }: { evidence: IdentityEvidence }): JSX.Element | null {
  switch (evidence.kind) {
    case 'seal':
      return (
        <span className="attribution-identity__seal" {...appTip(evidence.tip)}>
          <Icon name="identitySeal" size={13} label={evidence.tip} />
        </span>
      );
    case 'exception':
      return <span className="attribution-identity__exception" {...appTip(evidence.tip)}>{evidence.label}</span>;
    case 'quiet':
      return null;
  }
}

export type AttributionVariant = 'plain' | 'outlined';

export function AttributionIdentity({
  display,
  user,
  attribution,
  source,
  evidence: evidenceOverride,
  variant = 'plain',
  className = '',
}: {
  display: string;
  user?: ReadUserIdentity | null;
  attribution?: AttributionReadProjection | null;
  source?: string | null;
  /** Replaces the evidence derived from the evidence method, when the context says more than the method does. */
  evidence?: IdentityEvidence | null;
  /** `outlined` draws the identity as a muted bordered tag, for rows where it stands beside other inline text. */
  variant?: AttributionVariant;
  className?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const outlined = variant === 'outlined';
  const resolvedUser = attribution?.user ?? user ?? null;
  const methodEvidence = attribution?.evidence_method ? evidenceFor(attribution.evidence_method) : null;
  const evidence = evidenceOverride !== undefined ? evidenceOverride : methodEvidence;
  if (!attribution && !user) {
    const plainClass = [outlined && 'attribution-identity attribution-identity--outlined', className].filter(Boolean).join(' ');
    return <span className={plainClass || undefined}>{display}</span>;
  }

  return (
    <span className={['attribution-identity', outlined && 'attribution-identity--outlined', className].filter(Boolean).join(' ')}>
      <button
        type="button"
        className="attribution-identity__trigger"
        aria-label={`Show attribution for ${display}`}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <AgentProviderMark provider={resolvedUser?.provider} className="attribution-identity__provider" />
        <span className="attribution-identity__name" {...appTip((evidence ?? methodEvidence)?.tip)}>{display}</span>
        {evidence && <IdentityEvidenceMark evidence={evidence} />}
      </button>
      {open && (
        <dl className="attribution-identity__popover">
          {resolvedUser && <IdentityRow label="User" value={resolvedUser.display_name} />}
          {resolvedUser && <IdentityRow label="Kind" value={resolvedUser.kind} />}
          {attribution?.evidence_method && (
            <IdentityRow label="Evidence" value={attribution.evidence_method.replace(/_/g, ' ')} />
          )}
          {source && <IdentityRow label="Source" value={source.replace(/_/g, ' ')} />}
          {attribution?.credential && (
            <IdentityRow
              label="Credential"
              value={attribution.credential.label || attribution.credential.type}
            />
          )}
        </dl>
      )}
    </span>
  );
}

function IdentityRow({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

export function CopyButton({ value, label, className = 'ledger-copy-ref-button' }: {
  value: string;
  label: string;
  className?: string;
}): JSX.Element {
  const [copied, setCopied] = useState(false);
  const effectiveLabel = copied ? 'Copied' : label;

  const handleCopy = async () => {
    try {
      await copyText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button
      type="button"
      className={className}
      {...appTip(effectiveLabel)}
      aria-label={effectiveLabel}
      onClick={() => void handleCopy()}
    >
      {copied ? <Icon name="copied" /> : <Icon name="copy" size={10} />}
    </button>
  );
}

export async function copyText(value: string): Promise<void> {
  if (!value) throw new Error('copy failed');
  if (copyTextWithSelection(value)) return;

  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }

  throw new Error('copy failed');
}

function copyTextWithSelection(value: string): boolean {
  if (typeof document === 'undefined') return false;
  const selection = window.getSelection?.();
  const previousRanges: Range[] = [];
  if (selection) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      previousRanges.push(selection.getRangeAt(index).cloneRange());
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand?.('copy') ?? false;
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
    if (selection) {
      selection.removeAllRanges();
      previousRanges.forEach((range) => selection.addRange(range));
    }
  }
  return copied;
}
