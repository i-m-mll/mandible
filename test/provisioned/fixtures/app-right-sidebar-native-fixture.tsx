import { frameCommands } from '../../helpers/frame-commands';
import { Icon } from '../../../ui/src/components/icons/Icon';
import { useAnchoredMenu } from '../../../ui/src/hooks/useAnchoredMenu';
import { DetailPaneMenuTrigger } from '../../../ui/src/components/shared/DetailPaneMenuTrigger';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AppFrame } from '../../../ui/src/app-frame';
import { CHROME_APPEARANCE_DEFAULTS, normalizeChromeAppearance } from '../../../ui/src/chrome-appearance';
import { ViewSidebar } from '../../../ui/src/components/ViewSidebar';

import { ApiError } from '../../../ui/src/api';
import {
  AppRightSidebarSurface,
  APP_RAIL_WIDTHS,
  AppShellProvider,
  CHAT_DETAIL_PREVIEW_MIN_WIDTH,
  resolveAppFrameGeometry,
  type AppRightSidebarDescriptor,
} from '../../../ui/src/app-shell';
import { ChatAgents, ChatIssues, ChatPreview } from '../../../ui/src/chat/ChatRightSidebar';

const IDLE_OVERVIEW = { state: { kind: 'idle' as const }, refreshError: null };

import { DetailPaneHeader } from '../../../ui/src/components/shared/DetailPaneHeader';
import { DetailPaneOverlayContext } from '../../../ui/src/components/shared/DetailPaneShell';
import { useIntrinsicOverflowGroup } from '../../../ui/src/hooks/useIntrinsicOverflowGroup';
import { useAppRightSidebarState } from '../../../ui/src/right-sidebar-state';
import { ChatDetailFrame, conversationLoadFailure } from '../../../ui/src/views/conversations';
import { GraphDetailPane } from '../../../ui/src/views/graph';
import { TimelineInspectorFrame } from '../../../ui/src/views/timeline';

type Surface = 'chat' | 'graph' | 'timeline' | 'console';

function TestIcon({ kind }: { kind: string }): JSX.Element {
  return <svg className="app-icon" data-icon={kind} width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="6" /></svg>;
}

function ScrollFill(): JSX.Element {
  return <div aria-hidden="true" style={{ height: 900 }} />;
}


function RunOption({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <label className="session-controls__field">
      <span className="session-controls__label">{label}</span>
      <select className="session-controls__select" aria-label={label} value={value}>
        <option value={value}>{value}</option>
      </select>
    </label>
  );
}

function NativeComposer({ layoutKey }: { layoutKey: string }): JSX.Element {
  const geometry = useIntrinsicOverflowGroup(true, `Agent\u0000gpt-5.6-sol\u0000Medium\u0000${layoutKey}`);
  return (
    <div className="conv-compose" data-detail-pane-overlay-visual>
      <div className="conv-compose__controls">
        <div ref={geometry.containerRef} className={`conv-compose__runtime${geometry.overflowed ? ' conv-compose__runtime--run-options-overflow' : ''}`}>
          <div ref={geometry.contentRef} className="conv-compose__run-options-inline" aria-label="Run options" aria-hidden={geometry.overflowed ? 'true' : undefined} inert={geometry.overflowed || undefined}>
            <RunOption label="Mode" value="Agent" />
            <RunOption label="Model" value="gpt-5.6-sol" />
            <RunOption label="Reasoning effort" value="Medium" />
          </div>
          <span ref={geometry.fixedRef} className="conv-compose__runtime-actions">
            <button type="button" className="btn btn--ghost btn--sm conv-compose__run-options-trigger" data-overflow-trigger aria-label="Run options" title="Run options"><Icon name="more" /></button>
            <span className="context-usage">42%</span>
            <button type="button" className="chat-circle-action conv-compose__send" aria-label="Send"><Icon name="chatSubmit" /></button>
          </span>
        </div>
      </div>
    </div>
  );
}

function NativeTranscript(): JSX.Element {
  const overlay = useContext(DetailPaneOverlayContext);
  return (
    <div className="conv-transcript">
      <div className="chat-entity-link-boundary">
        <div className="stream-renderer">
          <div className="stream-renderer__scroll" ref={overlay?.registerScrollOwner}>
            <div style={{ height: 900 }} />
            <div data-transcript-final-content style={{ height: 24 }}>Final transcript line</div>
            <div aria-hidden="true" style={{ height: overlay?.scrollClearance ?? 0 }} />
          </div>
          <button type="button" className="chat-circle-action stream-renderer__scroll-btn" aria-label="Jump to latest" title="Jump to latest">
            <Icon name="jumpToLatest" />
          </button>
        </div>
      </div>
    </div>
  );
}

function ChatMain({ descriptor }: { descriptor: AppRightSidebarDescriptor }): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuStyle = useAnchoredMenu({ open: menuOpen, anchorRef, menuRef, onDismiss: () => setMenuOpen(false) });
  return (
    <ChatDetailFrame
      state="conversation"
      header={(
        <DetailPaneHeader
          variant="compact"
          title="A long conversation title that must yield space to the adjacent menu and persistent frame controls"
          supportingMetadata={<span>Workspace</span>}
          menu={<><DetailPaneMenuTrigger buttonRef={anchorRef} label="Conversation actions" expanded={menuOpen} onClick={() => setMenuOpen(open => !open)} />{menuOpen ? <div className="app-anchored-menu" ref={menuRef} role="menu" popover="manual" style={menuStyle}><button role="menuitem">Inspect conversation</button></div> : null}</>}
          actionsLabel="Chat sidebar"
        />
      )}
      overlayControl={<NativeComposer layoutKey={`${descriptor.open}\u0000${descriptor.width}`} />}
    >
      <NativeTranscript />
    </ChatDetailFrame>
  );
}

function Harness({ surface }: { surface: Surface }): JSX.Element {
  const scope = `native-${surface}`;
  const [stored, updateStored] = useAppRightSidebarState(scope, { open: true, width: 380 });
  const [tab, setTab] = useState(surface === 'console' ? 'settings' : 'issues');
  const [streamRevision, setStreamRevision] = useState(0);
  const [viewSidebarOpen, setViewSidebarOpen] = useState(true);
  const [viewportWidth, setViewportWidth] = useState(window.innerWidth);
  const [navigationWidth, setNavigationWidth] = useState(0);
  const [leftPreview, setLeftPreview] = useState<number | null>(null);
  const [rightPreview, setRightPreview] = useState<number | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [headerOwners, setHeaderOwners] = useState(0);
  const registerFrameHeader = useCallback(() => { setHeaderOwners(n => n + 1); return () => setHeaderOwners(n => n - 1); }, []);
  const [leftWidth, setLeftWidth] = useState(280);
  const setOpen = (open: boolean) => updateStored({ open });
  useLayoutEffect(() => {
    const resize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const descriptor = useMemo<AppRightSidebarDescriptor>(() => {
    if (surface === 'chat') return {
      id: scope, ariaLabel: 'Chat sidebar', kind: 'tabs', open: stored.open, width: stored.width,
      minWidth: CHAT_DETAIL_PREVIEW_MIN_WIDTH, maxWidth: 720,
      onOpenChange: setOpen, onWidthChange: (width) => updateStored({ width }), activeTab: tab,
      onActiveTabChange: setTab,
      tabs: [
        { id: 'issues', label: 'Issues', tooltip: 'Issues', icon: <TestIcon kind="issues" />, scrollOwner: 'detail', content: <ChatIssues load={IDLE_OVERVIEW} linkAction="preview" onPreview={() => undefined} /> },
        { id: 'agents', label: 'Agents', tooltip: 'Agents', icon: <TestIcon kind="agents" />, scrollOwner: 'detail', content: <ChatAgents load={IDLE_OVERVIEW} runs={[]} onOpenRun={() => undefined} conversationId="native" onOpenConversation={() => undefined} /> },
        { id: 'preview', label: 'Preview', tooltip: 'Preview', icon: <TestIcon kind="preview" />, scrollOwner: 'detail', content: <ChatPreview target={null} /> },
      ],
    };
    if (surface === 'graph') return {
      id: scope, ariaLabel: 'Graph detail', kind: 'panel', title: 'Graph detail', open: stored.open, width: stored.width,
      onOpenChange: setOpen, onWidthChange: (width) => updateStored({ width }),
      content: <><GraphDetailPane node={null} edges={[]} onNavigate={() => undefined} /><ScrollFill /></>,
    };
    if (surface === 'timeline') return {
      id: scope, ariaLabel: 'Timeline inspector', kind: 'panel', title: 'Timeline inspector', open: stored.open, width: stored.width,
      onOpenChange: setOpen, onWidthChange: (width) => updateStored({ width }),
      content: <><TimelineInspectorFrame><div className="timeline-inspector__content">Timeline selection</div></TimelineInspectorFrame><ScrollFill /></>,
    };
    return {
      id: scope, ariaLabel: 'Console details', kind: 'tabs', open: stored.open, width: stored.width,
      onOpenChange: setOpen, onWidthChange: (width) => updateStored({ width }), activeTab: tab,
      onActiveTabChange: setTab,
      tabs: [
        { id: 'settings', label: 'Session Settings', tooltip: 'Session Settings', icon: <TestIcon kind="settings" />, content: <><p>Terminal settings</p><ScrollFill /></> },
        { id: 'info', label: 'Message Info', tooltip: 'Message Info', icon: <TestIcon kind="info" />, content: <><p>Message details</p><ScrollFill /></> },
      ],
    };
  }, [stored.open, stored.width, surface, tab, streamRevision]);
  const deterministic = conversationLoadFailure(new ApiError('raw', 409, 'provider_metadata_missing'), true);
  const transient = conversationLoadFailure(new ApiError('raw', 503, 'provider_metadata_unavailable'), true);
  const shadowOverride = new URLSearchParams(location.search).get('shadow');
  const glassOverride = new URLSearchParams(location.search).get('glass');
  const appearanceOverride = shadowOverride ? JSON.parse(shadowOverride) : {};
  if (glassOverride !== null) appearanceOverride.glassTransparency = Number(glassOverride);
  const chromeAppearance = shadowOverride || glassOverride !== null ? { light: normalizeChromeAppearance(appearanceOverride, CHROME_APPEARANCE_DEFAULTS.light), dark: normalizeChromeAppearance(appearanceOverride, CHROME_APPEARANCE_DEFAULTS.dark) } : undefined;
  const railMode = new URLSearchParams(location.search).has('fullRail') ? 'both' : 'icons';
  const railWidth = APP_RAIL_WIDTHS[railMode];
  useLayoutEffect(() => {
    // Acts as the native host, which reports each placement on the root.
    const changeReservation = (event: Event) => {
      const reservation = (event as CustomEvent<number>).detail;
      document.documentElement.setAttribute('data-shell-window-controls', reservation > 0 ? 'overlay' : 'none');
      document.documentElement.style.setProperty('--shell-window-controls-reservation', `${reservation}px`);
    };
    window.addEventListener('fixture-native-reservation', changeReservation);
    return () => window.removeEventListener('fixture-native-reservation', changeReservation);
  }, []);
  const { right: layout, left } = resolveAppFrameGeometry({
    viewportWidth, railWidth, navigationWidth,
    viewSidebar: { open: viewSidebarOpen, width: leftPreview ?? leftWidth, minWidth: 118 },
    rightSidebar: { ...descriptor, width: rightPreview ?? descriptor.width },
  });
  return (
    <div className={`app-shell ${railMode === 'icons' ? 'app-shell--rail-icons' : ''} native-fixture native-fixture--${surface}`} style={{ '--app-rail-width': `${railWidth}px`, '--app-view-sidebar-width': `${left.size}px`, '--app-right-sidebar-width': `${layout.size}px` }}>
      <AppShellProvider value={{ active: true, rightSidebar: descriptor, frameHeaderHost: host, registerFrameHeader, registerRightSidebar: () => () => undefined, updateRightSidebar: () => undefined, registerInitialRouteLoad: () => undefined, setViewSidebarWidth: (width) => { if (width !== null) setLeftWidth(width); }, viewSidebarLayout: left, previewViewSidebarWidth: setLeftPreview }}>
      <AppFrame commands={frameCommands({ viewSidebarOpen: left.open, onViewSidebarToggle: () => setViewSidebarOpen(open => !open), rightSidebarLabel: descriptor.ariaLabel, rightSidebarOpen: layout.open, onRightSidebarOpenChange: setOpen })} chromeAppearance={chromeAppearance} headerHostRef={setHost} hasMainHeader={headerOwners > 0} viewSidebarAvailable viewSidebarOpen={left.open} rightSidebar={descriptor} rightSidebarOpen={layout.open} rightToggleRef={toggleRef} onNavigationWidthChange={setNavigationWidth} rail={<aside className="shell-frame__rail shell-scroll-rail app-rail" data-axis="y"><nav className="app-rail__nav" aria-label="Main navigation"><a className="app-rail__item" href="/console" aria-label="Chats"><TestIcon kind="chat" />{railMode === 'both' ? <span>Chats</span> : null}</a></nav></aside>}>
        <main className={`app-content app-content--${surface}`}>
          <div className="fixture-split">
          <ViewSidebar storageKey="fixture-left" defaultWidth={280} minWidth={118} hidden={!viewSidebarOpen} ariaLabel="Fixture"><div data-paint-probe-content>Left content</div></ViewSidebar>
          {surface === 'chat' ? <ChatMain descriptor={descriptor} /> : <div className="native-main">{surface} main</div>}
          </div>
          {surface === 'console' ? <button type="button" data-stream-update onClick={() => setStreamRevision(value => value + 1)}>Stream update {streamRevision}</button> : null}
          {surface === 'chat' ? <div data-title-errors data-deterministic-retry={String(deterministic.retryable)} data-transient-retry={String(transient.retryable)}>{deterministic.message}|{transient.message}</div> : null}
        </main>
        <AppRightSidebarSurface closeFocusRef={toggleRef} descriptor={descriptor} onOpenChange={setOpen} layout={layout} onPreviewWidth={setRightPreview} />
      </AppFrame>
      </AppShellProvider>
    </div>
  );
}

const surface = (new URLSearchParams(location.search).get('surface') ?? 'chat') as Surface;
flushSync(() => createRoot(document.body).render(<Harness surface={surface} />));
document.title = 'ready';
