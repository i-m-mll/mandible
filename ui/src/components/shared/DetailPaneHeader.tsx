import { FadeText, StatusIndicator } from '@window-shell/react/indicators';
import { useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { entityHref, type EntityKind } from '../../../../src/app-routes';
import { useRegisterCommands, type MandibleCommand } from '../../commands';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { shortIdentityRef } from '../../identity-refs';
import { Icon } from '../icons/Icon';
import { appTip } from './AppHoverTips';
import { ChoiceDropdown } from './ChoiceDropdown';
import { CommandMenuItems } from './CommandMenuItems';
import { copyText, CopyRefButton, DetailHeaderIdentity } from './DetailHeaderIdentity';
import { DetailPaneIconAction } from './DetailPaneIconAction';
import { DetailPaneMenuTrigger } from './DetailPaneMenuTrigger';
import { DetailPaneNotice } from './DetailPaneNotice';
import { DetailPaneRowContext, type DetailPanePresentation } from './DetailPaneShell';
import { useIsFrameHeader } from './FrameHeader';
import type { StatusEntry } from './status';

/** A compact header's identity: its context, short reference and copy affordance. */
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

type CompactDetailPaneHeaderProps = {
  variant: 'compact';
  presentation?: DetailPanePresentation;
  title: ReactNode;
  titleId?: string;
  titleTooltip?: string;
  /** Supporting context rendered with the title without adding another header row. */
  supportingMetadata?: ReactNode;
  selector?: DetailPaneHeaderSelector;
  className?: string;
  identity?: DetailPaneHeaderIdentity;
  /** Title-adjacent overflow or context menu. */
  menu?: ReactNode;
  menuLabel?: string;
  /** Fixed right-aligned provider, status, pill, or supporting control region. */
  metadata?: ReactNode;
  /** Fixed trailing actions. The shared row always places these after metadata. */
  actions?: ReactNode;
  actionsLabel?: string;
};

/** The entity's lifecycle state, shown as its pill; `open` makes the pill open the entity that settled it. */
export type DetailPaneHeaderState = { entry: StatusEntry; open?: { label: string; run(): void } };

/** One version of the entity. */
export type DetailPaneHeaderVersion = {
  id: string;
  /** Its ordinal, from 1 for the oldest. The header orders versions by it and reads the selector as `v{n}/{latest}`. */
  number: number;
  /** Text after `v{n}` in its row, such as a short ID or a date. */
  label?: string;
  state?: StatusEntry;
  /** The ambiguity-safe reference its row's copy icon copies. */
  copyRef: string;
};

export type DetailPaneHeaderVersions = {
  /** Accessible name of the selector, for example `Artifact version`. */
  label: string;
  items: readonly DetailPaneHeaderVersion[];
  selected: string;
  onSelect(id: string): void;
};

/**
 * What the entity's ellipsis offers after Copy ID and Copy link: the view's commands, which the view registers itself,
 * and the entity's metadata as label and value pairs.
 */
export type DetailPaneHeaderMenu = {
  commands?: readonly MandibleCommand[];
  metadata?: readonly { label: string; value: ReactNode }[];
};

/** Up to three metadata items, spread left, middle and right across the pane row; a view with tabs has no such row. */
export type DetailPaneMetadata = readonly [ReactNode] | readonly [ReactNode, ReactNode] | readonly [ReactNode, ReactNode, ReactNode];

type EntityDetailPaneHeaderProps = {
  variant: 'entity';
  presentation?: DetailPanePresentation;
  /** `ref` is the ambiguity-safe reference Copy ID copies; `link` is the entity's own route, which Copy link copies. */
  identity: { ref: string; link?: { entity: EntityKind; ref: string } };
  title: ReactNode;
  titleId?: string;
  state?: DetailPaneHeaderState;
  versions?: DetailPaneHeaderVersions;
  menu?: DetailPaneHeaderMenu;
  metadata?: DetailPaneMetadata;
  /** The pane row's icon actions. */
  actions?: ReactNode;
  actionsLabel?: string;
  className?: string;
};

type DetailPaneHeaderProps = CompactDetailPaneHeaderProps | EntityDetailPaneHeaderProps;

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
 * Canonical header composition for DetailPaneShell. The compact variant is a titled row. The entity variant renders
 * its data: title, state pill, version selector and ellipsis in the top bar, and metadata and actions in the pane row.
 */
export function DetailPaneHeader(props: DetailPaneHeaderProps): JSX.Element {
  return props.variant === 'compact' ? <CompactHeader {...props} /> : <EntityHeader {...props} />;
}

function CompactHeader({
  presentation = 'main',
  identity,
  title,
  titleId,
  titleTooltip,
  supportingMetadata,
  actions,
  actionsLabel = 'Detail actions',
  menu,
  menuLabel = 'Detail menu',
  metadata,
  selector,
  className,
}: CompactDetailPaneHeaderProps): JSX.Element {
  const frameHeader = useIsFrameHeader();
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

function EntityHeader({
  presentation = 'main',
  identity,
  title,
  titleId,
  state,
  versions,
  menu,
  metadata,
  actions,
  actionsLabel = 'Detail actions',
  className,
}: EntityDetailPaneHeaderProps): JSX.Element {
  const frameHeader = useIsFrameHeader();
  return (
    <>
      <div
        className={classNames('detail-pane-header', 'detail-pane-header--entity', className)}
        data-detail-pane-header-variant="entity"
        data-detail-pane-presentation={presentation}
      >
        <FadeText as="h2" className="detail-pane-header__title">
          <span id={titleId}>{title}</span>
        </FadeText>
        {state && (
          <div className="detail-pane-header__state">
            {state.open ? (
              <button type="button" className="detail-pane-header__state-open" {...appTip(state.open.label)}
                aria-label={state.open.label} onClick={state.open.run}>
                <StatusIndicator entry={state.entry} display="state" />
              </button>
            ) : <StatusIndicator entry={state.entry} display="state" />}
          </div>
        )}
        {versions && versions.items.length > 0 && <VersionSelector versions={versions} />}
        <EntityMenu identity={identity} menu={menu} registered={frameHeader && presentation === 'main'} />
      </div>
      <PaneRowParts metadata={metadata} actions={actions} actionsLabel={actionsLabel} />
    </>
  );
}

/** The compact version selector: `v{n}/{latest}` on the trigger, newest first in the list. */
function VersionSelector({ versions }: { versions: DetailPaneHeaderVersions }): JSX.Element {
  const ordered = [...versions.items].sort((left, right) => right.number - left.number);
  const latest = ordered[0]!.number;
  const selected = ordered.find(version => version.id === versions.selected);
  return (
    <div className="detail-pane-header__selector" role="group" aria-label={versions.label}>
      <ChoiceDropdown label={versions.label} prompt={versions.label} placement="bottom-end" value={versions.selected}
        triggerText={selected ? `v${selected.number}/${latest}` : undefined}
        choices={ordered.map(version => ({
          value: version.id,
          label: `v${version.number}${version.label ? ` · ${version.label}` : ''}`,
          state: version.state && <StatusIndicator entry={version.state} display="icon" />,
          copy: { value: version.copyRef, label: `Copy ${version.copyRef}` },
        }))}
        onChange={versions.onSelect} />
    </div>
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
  metadata: DetailPaneMetadata | undefined;
  actions: ReactNode;
  actionsLabel: string;
}): JSX.Element | null {
  const hosts = useContext(DetailPaneRowContext);
  if (!hosts) throw new Error('An entity DetailPaneHeader must be inside a DetailPaneShell or DetailPaneRow');
  return (
    <>
      {metadata && hosts.metadata
        && createPortal(<div className="detail-pane-header__metadata"><DetailPaneMetadataItems items={metadata} /></div>, hosts.metadata)}
      {actions !== undefined && actions !== null && hosts.actions
        && createPortal(<div className="detail-pane-header__actions" role="group" aria-label={actionsLabel}>{actions}</div>, hosts.actions)}
    </>
  );
}

/**
 * The entity's ellipsis: Copy ID, Copy link, the view's commands, then the entity's metadata. In the main top bar the
 * copy commands are also the view's commands. A failed copy shows as an error notice until the next copy succeeds.
 */
function EntityMenu({ identity, menu, registered }: {
  identity: EntityDetailPaneHeaderProps['identity'];
  menu: DetailPaneHeaderMenu | undefined;
  registered: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [copyFailure, setCopyFailure] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  const style = useAnchoredMenu({ open, anchorRef: triggerRef, menuRef, onDismiss: close, placement: 'bottom-end' });
  const id = identity.ref;
  const link = identity.link && new URL(entityHref(identity.link.entity, identity.link.ref), window.location.origin).href;
  const copyCommands = useMemo(() => {
    const copy = (commandId: string, title: string, label: string, value: string): MandibleCommand => ({
      id: commandId, title, label, context: 'view', enabled: true,
      run: () => {
        copyText(value).then(
          () => setCopyFailure(null),
          (error: unknown) => setCopyFailure(`${label} failed: ${error instanceof Error ? error.message : String(error)}`),
        );
      },
    });
    return [
      copy('detail.copyId', 'Copy ID', `Copy ${id}`, id),
      ...(link ? [copy('detail.copyLink', 'Copy link', `Copy link to ${id}`, link)] : []),
    ];
  }, [id, link]);
  useRegisterCommands(registered ? copyCommands : NO_COMMANDS);
  const metadata = menu?.metadata ?? [];
  return (
    <div className="detail-pane-header__menu">
      <DetailPaneMenuTrigger buttonRef={triggerRef} label="More" expanded={open} onClick={() => setOpen(current => !current)} />
      {open && (
        <div ref={menuRef} className="detail-pane-menu app-anchored-menu" role="menu" popover="manual" style={style}>
          <CommandMenuItems commands={copyCommands} onClose={close} />
          {menu?.commands && menu.commands.length > 0 && <>
            <div className="detail-pane-menu__separator" role="separator" />
            <CommandMenuItems commands={menu.commands} onClose={close} />
          </>}
          {metadata.length > 0 && <>
            <div className="detail-pane-menu__separator" role="separator" />
            <dl className="detail-pane-menu__metadata">
              {metadata.map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
            </dl>
          </>}
        </div>
      )}
      {copyFailure && (
        <DetailPaneNotice severity="error" density="compact" source="detail.copy"
          actions={<DetailPaneIconAction label="Dismiss" onClick={() => setCopyFailure(null)}><Icon name="dismiss" /></DetailPaneIconAction>}>
          {copyFailure}
        </DetailPaneNotice>
      )}
    </div>
  );
}

const NO_COMMANDS: readonly MandibleCommand[] = [];
