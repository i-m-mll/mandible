import { isAppPath } from '../app-history';
import { navigateTo } from '../routing';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { ChatEntityClickAction } from '../../../src/contracts';
import {
  previewableResourceFromAnchor,
  type PreviewableResourceRef,
} from '../resource-refs';
import { useAnchoredMenu } from '../hooks/useAnchoredMenu';
import { CommandMenuItems } from '../components/shared/CommandMenuItems';

export type ChatPreviewTarget = PreviewableResourceRef;
type ChatPreviewTargetResolver = (anchor: HTMLAnchorElement) => ChatPreviewTarget | null;

type LinkMenu = {
  target: ChatPreviewTarget;
};

function chatEntityLinkAction(
  defaultAction: ChatEntityClickAction,
  platform: 'mac' | 'other',
  modifiers: { metaKey: boolean; ctrlKey: boolean },
): ChatEntityClickAction {
  const alternate = platform === 'mac' ? modifiers.metaKey : modifiers.ctrlKey;
  if (!alternate) return defaultAction;
  return defaultAction === 'preview' ? 'open' : 'preview';
}

function currentChatPlatform(navigatorValue: Navigator = navigator): 'mac' | 'other' {
  const platform = navigatorValue.platform || navigatorValue.userAgent;
  return /mac|iphone|ipad|ipod/i.test(platform) ? 'mac' : 'other';
}

function openChatEntityNormally(target: ChatPreviewTarget): void {
  const url = new URL(target.href, window.location.href);
  if (url.origin === window.location.origin && isAppPath(url.pathname)) {
    navigateTo(`${url.pathname}${url.search}`);
    return;
  }
  window.location.assign(url.href);
}

export function ChatEntityLinkBoundary({
  children,
  defaultAction,
  onPreview,
  resolveTarget = previewableResourceFromAnchor,
  onOpenNormally = openChatEntityNormally,
  onLink,
}: {
  children: ReactNode;
  defaultAction: ChatEntityClickAction | null;
  onPreview: (target: ChatPreviewTarget) => void;
  /** Handles a plain click on any link in place, before entity links are considered; true when it did. */
  onLink?: (url: URL) => boolean;
  resolveTarget?: ChatPreviewTargetResolver;
  onOpenNormally?: (target: ChatPreviewTarget) => void;
}): JSX.Element {
  const [menu, setMenu] = useState<LinkMenu | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const menuStyle = useAnchoredMenu({
    open: menu !== null,
    anchorRef,
    menuRef,
    focusRef: anchorRef,
    onDismiss: () => setMenu(null),
    placement: 'bottom-start',
  });

  useEffect(() => {
    if (!menu) return undefined;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    return undefined;
  }, [menu]);

  const anchorFromEvent = (event: { target: EventTarget | null }): HTMLAnchorElement | null => {
    const target = event.target as Element | null;
    return target?.closest?.('a[href]') as HTMLAnchorElement | null;
  };

  const openMenu = (anchor: HTMLAnchorElement, target: ChatPreviewTarget) => {
    anchorRef.current = anchor;
    setMenu({ target });
  };

  return (
    <div
      className="chat-entity-link-boundary"
      onClickCapture={(event) => {
        if (event.button !== 0) return;
        const anchor = anchorFromEvent(event);
        if (anchor && onLink && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) {
          const url = URL.canParse(anchor.href) ? new URL(anchor.href) : null;
          if (url && onLink(url)) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
        }
        if (!defaultAction) return;
        const target = anchor ? resolveTarget(anchor) : null;
        if (!target) return;
        const action = chatEntityLinkAction(defaultAction, currentChatPlatform(), event);
        if (action === 'preview') {
          event.preventDefault();
          event.stopPropagation();
          onPreview(target);
        }
      }}
      onContextMenuCapture={(event) => {
        if (!defaultAction) return;
        const anchor = anchorFromEvent(event);
        const target = anchor ? resolveTarget(anchor) : null;
        if (!target) return;
        event.preventDefault();
        openMenu(anchor!, target);
      }}
      onKeyDownCapture={(event) => {
        if (!defaultAction) return;
        if (!(event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) return;
        const anchor = anchorFromEvent(event);
        const target = anchor ? resolveTarget(anchor) : null;
        if (!target || !anchor) return;
        event.preventDefault();
        openMenu(anchor, target);
      }}
    >
      {children}
      {menu ? (
        <div
          ref={menuRef}
          className="detail-pane-menu app-anchored-menu"
          role="menu"
          popover="manual"
          aria-label={`Actions for ${menu.target.label}`}
          style={menuStyle}
        >
          <CommandMenuItems onClose={() => setMenu(null)} commands={[
            { id: 'link.preview', title: 'Preview in sidebar', enabled: true, run: () => onPreview(menu.target) },
            { id: 'link.open', title: 'Open normally', enabled: true, run: () => onOpenNormally(menu.target) },
          ]} />
        </div>
      ) : null}
    </div>
  );
}
