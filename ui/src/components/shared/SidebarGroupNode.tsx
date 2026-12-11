import { Icon } from '../icons/Icon';
import { FadeText } from '@window-shell/react/indicators';
import { Children, isValidElement, type ReactNode, type MouseEvent as ReactMouseEvent } from 'react';
import { appTip } from './AppHoverTips';
import { ContextualAction } from './ContextualAction';
import { DisclosureChevronIcon } from './DisclosureChevronIcon';
import { SidebarDisclosureRegion } from './SidebarDisclosureRegion';
import { SidebarItemOverflowMenu } from './SidebarItemRow';
import { SidebarReorderHandle } from './SidebarReorderHandle';
import { SIDEBAR_TREE_PRIMARY, useSidebarTreeRow } from './SidebarTree';
import type { CommandMenuEntry } from '../../commands';
import type { SidebarDropTarget, SidebarReorderBinding } from './sidebar-order';

type SidebarGroupNodeCommonProps = {
  id: string;
  label: string;
  /**
   * A node produced by grouping or by the data, as opposed to a section the user curates. It shows only while it has
   * a visible descendant, or more to load.
   */
  derived?: boolean;
  headingDescription?: string;
  expanded: boolean;
  onToggle(): void;
  /** The node's own detail: the leading hover action opens it, and the header shows while it is open. */
  selection?: {
    selected: boolean;
    label: string;
    icon: ReactNode;
    onSelect(): void;
  };
  children: ReactNode;
  bodyAs?: 'div' | 'ul';
  className?: string;
  bodyClassName?: string;
  showDisclosure?: boolean;
  canShowMore?: boolean;
  loadingMore?: boolean;
  onShowMore?(): void;
  testIds?: {
    root?: string;
    heading?: string;
    action?: string;
    dragHandle?: string;
  };
  action?: {
    label: string;
    icon: ReactNode;
    onPress(): void;
    /** Keep the action visible while this group is expanded. */
    persistentWhenExpanded?: boolean;
  };
  /** The node's overflow menu; it is absent while it has no commands. */
  overflow?: { label: string; commands: readonly CommandMenuEntry[] };
  reorder?: SidebarReorderBinding;
  drop?: SidebarDropTarget;
};

type SidebarGroupNodeProps = SidebarGroupNodeCommonProps & (
  | {
    presentation: 'category';
    leadingIcon?: never;
    count?: never;
    countLabel?: never;
    countVisibility?: never;
  }
  | {
    presentation: 'nested';
    leadingIcon?: never;
    count?: number;
    countLabel?: string;
    countVisibility?: 'always' | 'interaction';
  }
  | {
    presentation: 'folder';
    leadingIcon: ReactNode;
    count?: number;
    countLabel?: string;
    countVisibility?: 'always' | 'interaction';
  }
);

/** Whether `children` holds anything visible: a derived node counts only through its own descendants. */
function hasVisibleDescendant(children: ReactNode): boolean {
  return Children.toArray(children).some((child) => {
    if (!isValidElement<SidebarGroupNodeProps>(child) || child.type !== SidebarGroupNode || !child.props.derived) return true;
    return Boolean(child.props.canShowMore && child.props.onShowMore) || hasVisibleDescendant(child.props.children);
  });
}

export function SidebarGroupNode(props: SidebarGroupNodeProps): JSX.Element | null {
  if (props.derived && !(props.canShowMore && props.onShowMore) && !hasVisibleDescendant(props.children)) return null;
  return <SidebarGroupNodeFrame {...props} />;
}

function SidebarGroupNodeFrame(props: SidebarGroupNodeProps): JSX.Element {
  const { id, expanded, children, bodyAs = 'div', bodyClassName = '', canShowMore = false, loadingMore = false, onShowMore, testIds, drop } = props;
  const bodyId = `${id}-body`;
  const controllerId = `${id}-heading`;
  const showMore = canShowMore && onShowMore ? (
    <button
      type="button"
      className="sidebar-group-node__show-more"
      onClick={onShowMore}
      disabled={loadingMore}
    >
      Show more
    </button>
  ) : null;
  const body = bodyAs === 'ul' ? (
    <>
      {children}
      {showMore ? <li className="sidebar-group-node__show-more-row">{showMore}</li> : null}
    </>
  ) : (
    <>
      {children}
      {showMore ? <div className="sidebar-group-node__show-more-row">{showMore}</div> : null}
    </>
  );

  return (
    <section
      className={sidebarGroupNodeClassName(props)}
      aria-labelledby={`${id}-heading`}
      data-testid={testIds?.root}
      {...drop?.handlers}
    >
      <SidebarGroupNodeHeader {...props} controls={bodyId} />
      <SidebarDisclosureRegion
        id={bodyId}
        controllerId={controllerId}
        expanded={expanded}
        contentAs={bodyAs}
        contentClassName={bodyClassName}
      >
        {body}
      </SidebarDisclosureRegion>
    </section>
  );
}

/** The classes of a group node's element, which its header's presentation reads. */
export function sidebarGroupNodeClassName({
  presentation, expanded, selection, leadingIcon, count, countVisibility = 'always', reorder, drop, className = '',
}: Pick<SidebarGroupNodeProps, 'presentation' | 'expanded' | 'selection' | 'leadingIcon' | 'count' | 'countVisibility' | 'reorder' | 'drop' | 'className'>): string {
  return `sidebar-group-node sidebar-group-node--${presentation}${expanded ? ' sidebar-group-node--expanded' : ''}${selection ? ' sidebar-group-node--selectable' : ''}${leadingIcon ? ' sidebar-group-node--with-icon' : ''}${count === undefined ? ' sidebar-group-node--without-count' : ''}${countVisibility === 'interaction' ? ' sidebar-group-node--interaction-count' : ''}${reorder ? ' sidebar-reorder-item' : ''}${reorder?.dragging ? ' sidebar-reorder-item--dragging' : ''}${reorder?.dropTarget ? ' sidebar-reorder-item--drop-target' : ''}${drop?.active ? ' sidebar-group-node--drop-target' : ''}${className ? ` ${className}` : ''}`;
}

export type SidebarGroupNodeHeaderProps = Omit<SidebarGroupNodeProps, 'children' | 'derived' | 'bodyAs' | 'bodyClassName' | 'canShowMore' | 'loadingMore' | 'onShowMore'> & {
  /** The id of the element the header folds, when there is one. */
  controls?: string;
};

/**
 * A group node's header: its heading, disclosure, reorder handle and actions. A windowed tree renders it as a row,
 * inside an element with `sidebarGroupNodeClassName`.
 */
export function SidebarGroupNodeHeader({
  id,
  label,
  headingDescription,
  count,
  countLabel,
  expanded,
  onToggle,
  selection,
  leadingIcon,
  showDisclosure = true,
  testIds,
  action,
  overflow,
  reorder,
  controls,
}: SidebarGroupNodeHeaderProps): JSX.Element {
  const tree = useSidebarTreeRow();
  const headingId = `${id}-heading`;
  const disclosureId = `${id}-disclosure`;
  const toggleFromHeader = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (target.closest('button, a, input, select, textarea, [role="button"]')) return;
    onToggle();
  };
  return (
    <div
      className={`sidebar-group-node__header contextual-action-owner${selection?.selected ? ' sidebar-group-node__header--selected' : ''}`}
      {...reorder?.root}
      onClick={toggleFromHeader}
    >
      <button
        id={headingId}
        type="button"
        className="sidebar-group-node__heading"
        aria-expanded={expanded}
        aria-controls={controls}
        aria-current={selection?.selected ? 'page' : undefined}
        aria-description={headingDescription}
        data-testid={testIds?.heading}
        aria-describedby={reorder?.control['aria-describedby']}
        aria-keyshortcuts={reorder?.control['aria-keyshortcuts']}
        tabIndex={tree?.tabIndex}
        {...tree && SIDEBAR_TREE_PRIMARY}
        onKeyDown={reorder?.control.onKeyDown}
        onClick={onToggle}
      >
        {leadingIcon ? <span className="sidebar-group-node__leading" aria-hidden="true">{leadingIcon}</span> : null}
        <FadeText as="strong">{label}</FadeText>
        {count === undefined ? null : <em className="sidebar-group-node__count" aria-label={countLabel}>{count}</em>}
      </button>
      {showDisclosure ? (
        <button
          id={disclosureId}
          type="button"
          className="sidebar-group-node__disclosure"
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${label}`}
          aria-expanded={expanded}
          aria-controls={controls}
          tabIndex={tree ? -1 : undefined}
          onClick={onToggle}
        >
          <DisclosureChevronIcon expanded={expanded} />
        </button>
      ) : null}
      {reorder?.handleOnly ? (
        <span className="sidebar-group-node__reorder-slot contextual-action-group">
          <SidebarReorderHandle binding={reorder} testId={testIds?.dragHandle} />
        </span>
      ) : null}
      {selection || action || overflow?.commands.length ? (
        <span className={`sidebar-group-node__action-slot contextual-action-group${action?.persistentWhenExpanded && expanded ? ' contextual-action-group--persistent' : ''}`}>
          {selection ? (
            <ContextualAction
              className="sidebar-group-node__action"
              aria-label={selection.label}
              {...appTip(selection.label)}
              onClick={selection.onSelect}
            >
              {selection.icon}
            </ContextualAction>
          ) : null}
          {action ? (
            <ContextualAction
              className="sidebar-group-node__action"
              aria-label={action.label}
              {...appTip(action.label)}
              data-testid={testIds?.action}
              onClick={action.onPress}
            >
              {action.icon}
            </ContextualAction>
          ) : null}
          {overflow ? <SidebarItemOverflowMenu label={overflow.label} commands={overflow.commands} /> : null}
        </span>
      ) : null}
    </div>
  );
}

export function SidebarBriefingBundleIcon({ expanded, size = 14 }: { expanded: boolean; size?: number }): JSX.Element {
  return <Icon name={expanded ? 'briefingBundleExpanded' : 'briefingBundleCollapsed'} size={size} data-sidebar-group-icon="briefing-bundle" data-sidebar-group-icon-state={expanded ? 'layers' : 'briefcase'} />;
}
