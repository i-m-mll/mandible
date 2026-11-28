import { FadeText } from '@window-shell/react/indicators';
import { useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { entityHref, type EntityKind } from '../../../../src/app-routes';
import { useRegisterCommands, type MandibleCommand } from '../../commands';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { shortIdentityRef } from '../../identity-refs';
import { appTip } from './AppHoverTips';
import { CommandMenuItems } from './CommandMenuItems';
import { copyText, CopyRefButton, DetailHeaderIdentity } from './DetailHeaderIdentity';
import { DetailPaneMenuTrigger } from './DetailPaneMenuTrigger';
import { DetailPaneRowContext, type DetailPanePresentation } from './DetailPaneShell';
import { useIsFrameHeader } from './FrameHeader';

type DetailPaneHeaderIdentity = {
  /** Human entity kind or owning context, for example `Issue` or `mandible`. */
  entityLabel?: string;
  /** Ambiguity-safe short reference rendered in the header. Never pass the full ID here. */
  displayRef: string;
  /** Exact canonical authority retained for API and storage operations. */
  canonicalRef: string;
  /** Ordinary ambiguity-safe clipboard ref. Defaults to compacting canonicalRef. */
  copyRef?: string;
  copyLabel?: string;
  /** The entity's own route, which "Copy link" copies; omit for an entity without one. */
  link?: { entity: EntityKind; ref: string };
};

type DetailPaneHeaderSelector = {
  /** Accessible name for the selection and selected-reference copy controls. */
  label: string;
  /** Bare selection control; the header owns its shared wrapper and preset. */
  control: ReactNode;
  /** Exact canonical authority for the currently selected item. */
  selectedCanonicalRef: string;
  /** Ordinary ambiguity-safe clipboard ref. Defaults to compacting selectedCanonicalRef. */
  selectedCopyRef?: string;
  /** When identity already owns the same copy affordance. */
  copyReference?: false;
  copyLabel?: string;
};

type DetailPaneHeaderBaseProps = {
  presentation?: DetailPanePresentation;
  title: ReactNode;
  titleId?: string;
  titleTooltip?: string;
  /** Supporting context rendered with the title without adding another header row. */
  supportingMetadata?: ReactNode;
  selector?: DetailPaneHeaderSelector;
  className?: string;
};

type DetailPaneHeaderActionFields = {
  actions?: ReactNode;
  actionsLabel?: string;
  menu?: never;
  menuLabel?: never;
  metadata?: never;
};

type StandardOrCompactDetailPaneHeaderFields = {
  status?: ReactNode;
  state?: never;
  secondaryMetadata?: ReactNode;
};

type StandardDetailPaneHeaderProps = DetailPaneHeaderBaseProps & DetailPaneHeaderActionFields & StandardOrCompactDetailPaneHeaderFields & {
  variant: 'standard';
  identity: DetailPaneHeaderIdentity;
};

type CompactDetailPaneHeaderProps = DetailPaneHeaderBaseProps & {
  variant: 'compact';
  identity?: DetailPaneHeaderIdentity;
  /** Title-adjacent overflow or context menu. */
  menu?: ReactNode;
  menuLabel?: string;
  /** Fixed right-aligned provider, status, pill, or supporting control region. */
  metadata?: ReactNode;
  /** Fixed trailing actions. The shared row always places these after metadata. */
  actions?: ReactNode;
  actionsLabel?: string;
  status?: never;
  state?: never;
  secondaryMetadata?: never;
};

type VersionedDetailPaneHeaderProps = DetailPaneHeaderBaseProps & DetailPaneHeaderActionFields & {
  variant: 'versioned';
  identity: DetailPaneHeaderIdentity;
  /** Subdued logical/version state, for example `Latest`. */
  state?: ReactNode;
  status?: never;
  /** Versioned headers have exactly two rows. */
  secondaryMetadata?: never;
};

type DetailPaneHeaderProps =
  | StandardDetailPaneHeaderProps
  | CompactDetailPaneHeaderProps
  | VersionedDetailPaneHeaderProps;

function classNames(...values: Array<string | undefined>): string {
  return values.filter(Boolean).join(' ');
}

function renderIdentity(identity: DetailPaneHeaderIdentity): JSX.Element {
  return (
    <DetailHeaderIdentity
      className="detail-pane-header__identity"
      contextClassName="detail-pane-header__entity"
      shortIdClassName="detail-pane-header__display-ref"
      contextLabel={identity.entityLabel}
      shortId={identity.displayRef}
      copyValue={identity.copyRef ?? shortIdentityRef(identity.canonicalRef)}
      copyLabel={
        identity.copyLabel
        ?? (identity.entityLabel
          ? `Copy ${identity.entityLabel} reference`
          : 'Copy reference')
      }
    />
  );
}

/**
 * Canonical header composition for DetailPaneShell. It owns identity, title,
 * status, selector, metadata, and actions so consumers only supply meaning.
 */
export function DetailPaneHeader({
  variant,
  presentation = 'main',
  identity,
  title,
  titleId,
  titleTooltip,
  supportingMetadata,
  status,
  state,
  actions,
  actionsLabel = 'Detail actions',
  menu,
  menuLabel = 'Detail menu',
  metadata,
  selector,
  secondaryMetadata,
  className,
}: DetailPaneHeaderProps): JSX.Element {
  const frameHeader = useIsFrameHeader();
  if (variant === 'compact') {
    return (
      <div
        className={classNames('detail-pane-header', 'detail-pane-header--compact', className)}
        data-detail-pane-header-variant="compact"
        data-detail-pane-presentation={presentation}
      >
        <div className="detail-pane-header__main">
          <div className="detail-pane-header__title-row">
            {supportingMetadata !== undefined && supportingMetadata !== null ? (
              <div className="detail-pane-header__title-block">
                <h2 id={titleId} className="detail-pane-header__title" {...(frameHeader ? appTip(titleTooltip) : { title: titleTooltip })}>
                  {title}
                </h2>
                <div className="detail-pane-header__supporting-metadata">{supportingMetadata}</div>
              </div>
            ) : (
              <h2 id={titleId} className="detail-pane-header__title" {...(frameHeader ? appTip(titleTooltip) : { title: titleTooltip })}>
                {title}
              </h2>
            )}
            {menu !== undefined && menu !== null && (
              <div className="detail-pane-header__menu" role="group" aria-label={menuLabel}>
                {menu}
              </div>
            )}
          </div>
          {(identity || (metadata !== undefined && metadata !== null) || selector) && (
            <div className="detail-pane-header__compact-metadata">
              {identity && renderIdentity(identity)}
              {metadata !== undefined && metadata !== null && metadata}
              {selector && (
                <div className="detail-pane-header__selector" role="group" aria-label={selector.label}>
                  <div className="detail-pane-header__selector-control">{selector.control}</div>
                  {selector.copyReference !== false && <CopyRefButton
                    value={selector.selectedCopyRef ?? shortIdentityRef(selector.selectedCanonicalRef)}
                    label={selector.copyLabel ?? `Copy selected ${selector.label.toLowerCase()} reference`}
                  />}
                </div>
              )}
            </div>
          )}
          {(actions !== undefined && actions !== null) ? (
            <div
              className="detail-pane-header__actions"
              role="group"
              aria-label={actionsLabel}
            >
              {actions}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  const lifecycle = variant === 'versioned' ? state : status;
  const metadataNode = secondaryMetadata ?? supportingMetadata;
  return (
    <>
      <div
        className={classNames('detail-pane-header', 'detail-pane-header--entity', className)}
        data-detail-pane-header-variant={variant}
        data-detail-pane-presentation={presentation}
      >
        <FadeText as="h2" className="detail-pane-header__title">
          <span id={titleId}>{title}</span>
        </FadeText>
        {lifecycle !== undefined && lifecycle !== null && <div className="detail-pane-header__state">{lifecycle}</div>}
        {selector && (
          <div className="detail-pane-header__selector" role="group" aria-label={selector.label}>
            {selector.control}
          </div>
        )}
        <EntityMenu identity={identity} registered={frameHeader && presentation === 'main'} />
      </div>
      <PaneRowParts metadata={metadataNode} actions={actions} actionsLabel={actionsLabel} />
    </>
  );
}

/**
 * An entity's metadata as up to three items, spread left, middle and right across the pane row, and stacked one per
 * line when the row is very narrow.
 */
export function DetailPaneMetadataItems({ items }: { items: readonly ReactNode[] }): JSX.Element {
  return <div className="detail-pane-metadata-items">{items.map((item, index) => <span key={index}>{item}</span>)}</div>;
}

/** Places an entity header's metadata and view actions in the pane row of the shell or row that encloses it. */
function PaneRowParts({ metadata, actions, actionsLabel }: {
  metadata: ReactNode;
  actions: ReactNode;
  actionsLabel: string;
}): JSX.Element | null {
  const hosts = useContext(DetailPaneRowContext);
  if (!hosts) throw new Error('An entity DetailPaneHeader must be inside a DetailPaneShell or DetailPaneRow');
  return (
    <>
      {metadata !== undefined && metadata !== null && hosts.metadata
        && createPortal(<div className="detail-pane-header__metadata">{metadata}</div>, hosts.metadata)}
      {actions !== undefined && actions !== null && hosts.actions
        && createPortal(<div className="detail-pane-header__actions" role="group" aria-label={actionsLabel}>{actions}</div>, hosts.actions)}
    </>
  );
}

function copyCommand(id: string, title: string, label: string, value: string): MandibleCommand {
  return { id, title, label, context: 'view', enabled: true, run: () => { void copyText(value).catch(() => undefined); } };
}

/** The entity's ellipsis: copying its ID and its link. In the main top bar these are also the view's commands. */
function EntityMenu({ identity, registered }: { identity: DetailPaneHeaderIdentity; registered: boolean }): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  const style = useAnchoredMenu({ open, anchorRef: triggerRef, menuRef, onDismiss: close, placement: 'bottom-end' });
  const id = identity.copyRef ?? shortIdentityRef(identity.canonicalRef);
  const link = identity.link && new URL(entityHref(identity.link.entity, identity.link.ref), window.location.origin).href;
  const commands = useMemo(() => [
    copyCommand('detail.copyId', 'Copy ID', `Copy ${id}`, id),
    ...(link ? [copyCommand('detail.copyLink', 'Copy link', `Copy link to ${id}`, link)] : []),
  ], [id, link]);
  useRegisterCommands(registered ? commands : NO_COMMANDS);
  return (
    <div className="detail-pane-header__menu">
      <DetailPaneMenuTrigger buttonRef={triggerRef} label="More" expanded={open} onClick={() => setOpen(current => !current)} />
      {open && (
        <div ref={menuRef} className="detail-pane-menu app-anchored-menu" role="menu" popover="manual" style={style}>
          <CommandMenuItems commands={commands} onClose={close} />
        </div>
      )}
    </div>
  );
}

const NO_COMMANDS: readonly MandibleCommand[] = [];
