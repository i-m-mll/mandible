import { FadeText, StatusIndicator } from '@window-shell/react/indicators';
import { useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { entityHref, type EntityKind } from '../../../../src/app-routes';
import { command, useRegisterCommands, type CommandMenuEntry, type RegistryCommand } from '../../commands';
import { useAnchoredMenu } from '../../hooks/useAnchoredMenu';
import { shortIdentityRef } from '../../identity-refs';
import { Icon } from '../icons/Icon';
import { appTip } from './AppHoverTips';
import { ChoiceDropdown } from './ChoiceDropdown';
import { CommandMenuGroups } from './CommandMenuItems';
import { copyText, CopyRefButton, DetailHeaderIdentity } from './DetailHeaderIdentity';
import { DetailPaneIconAction } from './DetailPaneIconAction';
import { DetailPaneMenuTrigger } from './DetailPaneMenuTrigger';
import { EntityTagsEditor } from './EntityTagsEditor';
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
/** The entity's state; `tip` explains it on hover when its label alone does not. */
export type DetailPaneHeaderState = { entry: StatusEntry; tip?: string; open?: { label: string; run(): void } };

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
  /** The shown version: the pinned one, or the newest while the view follows it. */
  selected: string;
  /** Pins a version, the newest included. */
  onSelect(id: string): void;
  /**
   * Present when the view can follow the newest version as it changes. The ellipsis then offers Pin while following and
   * Follow latest while pinned.
   */
  follow?: { following: boolean; onFollow(): void };
};

/**
 * What the entity's ellipsis offers after Copy ID and Copy link: the view's commands, which the view registers itself,
 * and the entity's metadata as label and value pairs, led by the tag editor of a taggable entity's `tags.ref`.
 */
export type DetailPaneHeaderMenu = {
  commands?: readonly CommandMenuEntry[];
  tags?: { ref: string };
  metadata?: readonly { label: string; value: ReactNode }[];
};

type EntityDetailPaneHeaderProps = {
  variant: 'entity';
  presentation?: DetailPanePresentation;
  /** `ref` is the ambiguity-safe reference Copy ID copies; `link` is the entity's own route, which Copy link copies. */
  identity: { ref: string; link?: { entity: EntityKind; ref: string } };
  /** Marks the entity's kind before its title, where the view alone does not tell it apart. */
  icon?: ReactNode;
  title: ReactNode;
  titleId?: string;
  state?: DetailPaneHeaderState;
  versions?: DetailPaneHeaderVersions;
  menu?: DetailPaneHeaderMenu;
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
 * its data: title, state pill, version selector and ellipsis in the top bar, and actions in the pane row. Its metadata
 * line is the first row of the view's `DetailPaneReadingColumn`.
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
  icon,
  title,
  titleId,
  state,
  versions,
  menu,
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
        {icon && <span className="detail-pane-header__icon" aria-hidden="true">{icon}</span>}
        <FadeText as="h2" className="detail-pane-header__title">
          <span id={titleId}>{title}</span>
        </FadeText>
        {state && (
          <div className="detail-pane-header__state" {...appTip(state.open ? undefined : state.tip)}>
            {state.open ? (
              <button type="button" className="detail-pane-header__state-open" {...appTip(state.open.label)}
                aria-label={state.open.label} onClick={state.open.run}>
                <StatusIndicator entry={state.entry} display="state" />
              </button>
            ) : <StatusIndicator entry={state.entry} display="state" />}
          </div>
        )}
        {versions && versions.items.length > 0 && <VersionSelector versions={versions} />}
        <EntityMenu identity={identity} versions={versions} menu={menu} registered={frameHeader && presentation === 'main'} />
      </div>
      <PaneRowActions actions={actions} actionsLabel={actionsLabel} />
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
        hint={versions.follow && (versions.follow.following ? 'Following latest' : 'Pinned')}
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

/** Places an entity header's view actions in the pane row of the shell or row that encloses it. */
function PaneRowActions({ actions, actionsLabel }: { actions: ReactNode; actionsLabel: string }): JSX.Element | null {
  const hosts = useContext(DetailPaneRowContext);
  if (!hosts) throw new Error('An entity DetailPaneHeader must be inside a DetailPaneShell or DetailPaneRow');
  return actions !== undefined && actions !== null && hosts.actions
    ? createPortal(<div className="detail-pane-header__actions" role="group" aria-label={actionsLabel}>{actions}</div>, hosts.actions)
    : null;
}

/**
 * The entity's ellipsis: Copy ID, Copy link, the view's commands, then the entity's metadata. In the main top bar the
 * copy commands are also the view's commands. A failed copy shows as an error notice until the next copy succeeds.
 */
function EntityMenu({ identity, versions, menu, registered }: {
  identity: EntityDetailPaneHeaderProps['identity'];
  versions: DetailPaneHeaderVersions | undefined;
  menu: DetailPaneHeaderMenu | undefined;
  registered: boolean;
}): JSX.Element {
  const [copyFailure, setCopyFailure] = useState<string | null>(null);
  const id = identity.ref;
  const link = identity.link && new URL(entityHref(identity.link.entity, identity.link.ref), window.location.origin).href;
  const copyCommands = useMemo(() => {
    const copy = (commandId: 'detail.copyId' | 'detail.copyLink', label: string, value: string) => command(commandId, {
      label, enabled: true,
      run: () => {
        copyText(value).then(
          () => setCopyFailure(null),
          (error: unknown) => setCopyFailure(`${label} failed: ${error instanceof Error ? error.message : String(error)}`),
        );
      },
    });
    return [
      copy('detail.copyId', `Copy ${id}`, id),
      ...(link ? [copy('detail.copyLink', `Copy link to ${id}`, link)] : []),
    ];
  }, [id, link]);
  const versionCommands = useVersionFollowCommands(versions);
  const ownCommands = useMemo(() => [...copyCommands, ...versionCommands], [copyCommands, versionCommands]);
  useRegisterCommands(registered ? ownCommands : NO_COMMANDS);
  return (
    <div className="detail-pane-header__menu">
      <DetailPaneEllipsisMenu groups={[copyCommands, versionCommands, menu?.commands ?? []]} metadata={[
        ...menu?.tags ? [{ label: 'Tags', value: <EntityTagsEditor entity={menu.tags.ref} /> }] : [],
        ...menu?.metadata ?? [],
      ]} />
      {copyFailure && (
        <DetailPaneNotice severity="error" density="compact" source="detail.copy"
          actions={<DetailPaneIconAction label="Dismiss" onClick={() => setCopyFailure(null)}><Icon name="dismiss" /></DetailPaneIconAction>}>
          {copyFailure}
        </DetailPaneNotice>
      )}
    </div>
  );
}

/**
 * An ellipsis whose menu lists groups of commands, then metadata as label and value pairs, each part apart from the
 * next. The entity header's ellipsis, and a compact header's `menu`.
 */
export function DetailPaneEllipsisMenu({ groups, metadata = [], label = 'More' }: {
  groups: readonly (readonly CommandMenuEntry[])[];
  metadata?: DetailPaneHeaderMenu['metadata'];
  label?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  const style = useAnchoredMenu({ open, anchorRef: triggerRef, menuRef, onDismiss: close, placement: 'bottom-end' });
  const filled = groups.filter((group) => group.length > 0);
  return (
    <>
      <DetailPaneMenuTrigger buttonRef={triggerRef} label={label} expanded={open} onClick={() => setOpen(current => !current)} />
      {open && (
        <div ref={menuRef} className="detail-pane-menu app-anchored-menu" role="menu" popover="manual" style={style}>
          <CommandMenuGroups groups={filled.map((commands) => ({ commands }))} onClose={close} />
          {metadata.length > 0 && <>
            {filled.length > 0 && <div className="detail-pane-menu__separator" role="separator" />}
            <dl className="detail-pane-menu__metadata">
              {metadata.map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
            </dl>
          </>}
        </div>
      )}
    </>
  );
}

const NO_COMMANDS: readonly RegistryCommand[] = [];

/**
 * Pin the shown version while following the newest; follow the newest again while pinned. The commands change only when
 * what they offer changes, and always act through the latest `versions`.
 */
function useVersionFollowCommands(versions: DetailPaneHeaderVersions | undefined): readonly RegistryCommand[] {
  const latest = useRef(versions);
  latest.current = versions;
  const following = versions?.follow?.following;
  const shown = versions?.items.find(version => version.id === versions.selected);
  const label = versions?.label.toLowerCase();
  return useMemo(() => {
    if (following === undefined || label === undefined) return NO_COMMANDS;
    if (following) {
      if (!shown) return NO_COMMANDS;
      const { id, number } = shown;
      return [command('detail.pinVersion', {
        display: number, label: `Pin ${label} v${number}`, enabled: true, run: () => latest.current?.onSelect(id),
      })];
    }
    return [command('detail.followLatest', {
      label: `Follow the latest ${label}`, enabled: true, run: () => latest.current?.follow?.onFollow(),
    })];
  }, [following, shown?.id, shown?.number, label]);
}
