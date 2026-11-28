import { Icon } from '../icons/Icon';
import { type ReactNode, useState } from 'react';
import { appTip } from './AppHoverTips';
import { AgentProviderMark } from './OfficialProviderMark';
import type { AttributionReadProjection, ReadUserIdentity } from '../../api';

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
      <CopyRefButton value={copyValue} label={copyLabel ?? `Copy ${copyValue}`} />
      {children}
    </div>
  );
}

/** Ordinary evidence shows as the seal, with the evidence in its hover tip; an exception is also said in text. */
export type IdentityEvidence =
  | { kind: 'seal'; tip: string }
  | { kind: 'exception'; label: string; tip: string };

/**
 * The evidence shown beside an attributed author, from its stored evidence_method.
 * system_internal (the daemon system user) and NULL/unattributed rows show none:
 * an unattributed row must never grow a false identity affordance.
 */
function evidenceFor(method: string | null | undefined): IdentityEvidence | null {
  switch (method) {
    case 'api_token':
      return { kind: 'seal', tip: 'Verified by API token' };
    case 'credential_signature':
      return { kind: 'seal', tip: 'Verified by credential signature' };
    case 'session_claim':
      return { kind: 'exception', label: 'Claimed', tip: 'Taken from the session binding, not verified' };
    default:
      return null;
  }
}

export function IdentityEvidenceMark({ evidence }: { evidence: IdentityEvidence }): JSX.Element {
  return evidence.kind === 'seal' ? (
    <span className="attribution-identity__seal" {...appTip(evidence.tip)}>
      <Icon name="identitySeal" size={13} label={evidence.tip} />
    </span>
  ) : (
    <span className="attribution-identity__exception" {...appTip(evidence.tip)}>{evidence.label}</span>
  );
}

export function AttributionIdentity({
  display,
  user,
  attribution,
  source,
  evidence: evidenceOverride,
  className = '',
}: {
  display: string;
  user?: ReadUserIdentity | null;
  attribution?: AttributionReadProjection | null;
  source?: string | null;
  /** Replaces the evidence derived from the evidence method, when the context says more than the method does. */
  evidence?: IdentityEvidence | null;
  className?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const resolvedUser = attribution?.user ?? user ?? null;
  const evidence = evidenceOverride !== undefined ? evidenceOverride : evidenceFor(attribution?.evidence_method);
  const hasProvenance = Boolean(
    resolvedUser || attribution?.evidence_method || attribution?.credential || source,
  );
  if (!hasProvenance) return <span className={className || undefined}>{display}</span>;

  return (
    <span className={`attribution-identity${className ? ` ${className}` : ''}`}>
      <button
        type="button"
        className="attribution-identity__trigger"
        aria-label={`Show attribution for ${display}`}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <AgentProviderMark provider={resolvedUser?.provider} className="attribution-identity__provider" />
        <span className="attribution-identity__name">{display}</span>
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

export function CopyRefButton({ value, label }: { value: string; label: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const effectiveLabel = copied ? 'Copied reference' : label;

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
      className="ledger-copy-ref-button"
      {...appTip(copied ? 'Copied' : label)}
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
