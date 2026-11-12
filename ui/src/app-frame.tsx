import { Icon } from './components/icons/Icon';
import { appTip } from './components/shared/AppHoverTips';
import type { AppHistoryNavigation } from './app-history';
import type { ComponentChildren, Ref } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { chromeAppearanceFrameStyles, type ChromeAppearanceThemes } from './chrome-appearance';

import { AppRightSidebarHeaderControls, AppRightSidebarToggleButton, ViewSidebarIcon, type AppRightSidebarDescriptor } from './app-shell';
import './styles/app-frame.css';

export function AppFrame({ navigation, chromeAppearance, nativeControlsReservation, rail, layoutClassName = '', children, headerHostRef, hasMainHeader, viewSidebarOpen, viewSidebarAvailable, onViewSidebarToggle, rightSidebar, rightSidebarOpen, onRightSidebarOpenChange, rightToggleRef, onNavigationWidthChange }: {
  navigation: AppHistoryNavigation;
  chromeAppearance?: Readonly<ChromeAppearanceThemes>;
  nativeControlsReservation: number;
  rail: ComponentChildren;
  layoutClassName?: string;
  children: ComponentChildren;
  headerHostRef: Ref<HTMLDivElement>;
  hasMainHeader: boolean;
  viewSidebarOpen: boolean;
  viewSidebarAvailable: boolean;
  onViewSidebarToggle(): void;
  rightSidebar: AppRightSidebarDescriptor | null;
  rightSidebarOpen: boolean;
  onRightSidebarOpenChange(open: boolean): void;
  rightToggleRef?: Ref<HTMLButtonElement>;
  onNavigationWidthChange?(width: number): void;
}): JSX.Element {
  const navigationRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!onNavigationWidthChange) return;
    const element = navigationRef.current!;
    const measure = () => {
      const right = element.lastElementChild?.getBoundingClientRect().right ?? 0;
      const left = element.getBoundingClientRect().left;
      const padding = Number.parseFloat(getComputedStyle(element).paddingInlineEnd);
      onNavigationWidthChange(Math.ceil(right - left + padding));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const control of element.children) observer.observe(control);
    measure();
    return () => observer.disconnect();
  }, [nativeControlsReservation, onNavigationWidthChange, viewSidebarAvailable]);
  const leftLabel = viewSidebarOpen ? 'Hide view sidebar' : 'Show view sidebar';
  return <div data-preview-typography={chromeAppearance ? 'absolute' : undefined} style={chromeAppearanceFrameStyles(chromeAppearance) as JSX.CSSProperties} className={`shell-frame app-frame${hasMainHeader ? ' app-frame--main-header' : ''}${viewSidebarOpen ? ' app-frame--left-open' : ''}${rightSidebarOpen ? ' app-frame--right-open' : ''}`}>
    <header className="shell-frame__bar app-frame__bar" aria-label="Application controls" data-app-surface="chrome" data-native-drag-boundary>
      <div className="app-frame__navigation" ref={navigationRef}>
        {nativeControlsReservation > 0 ? <span className="app-frame__native-controls" aria-hidden="true" /> : null}
        <span className="app-frame__logo" aria-hidden="true"><span className="app-header__logo" style={{ '--app-header-logo-image': 'url("/header-logo.svg")' } as JSX.CSSProperties} /></span>
        <button type="button" className="app-frame__button app-frame__history-button" aria-label="Back" {...appTip("Back")} disabled={!navigation.canBack} onClick={navigation.back}><Icon name="historyBack" /></button>
        <button type="button" className="app-frame__button app-frame__history-button" aria-label="Forward" {...appTip("Forward")} disabled={!navigation.canForward} onClick={navigation.forward}><Icon name="historyForward" /></button>
        {viewSidebarAvailable ? <button type="button" className="app-frame__button" aria-label={leftLabel} {...appTip(leftLabel)} aria-pressed={viewSidebarOpen} onClick={onViewSidebarToggle}><ViewSidebarIcon open={viewSidebarOpen} /></button> : null}
      </div>
      <div className="shell-frame__cell app-frame__main-header" data-separated={hasMainHeader || undefined} ref={headerHostRef} />
      {rightSidebar ? <div className="shell-frame__cell app-frame__right" data-separated={hasMainHeader || rightSidebarOpen || undefined}>
        {rightSidebarOpen ? <AppRightSidebarHeaderControls descriptor={rightSidebar} /> : null}
        <AppRightSidebarToggleButton descriptor={rightSidebar} buttonRef={rightToggleRef} open={rightSidebarOpen} onOpenChange={onRightSidebarOpenChange} />
      </div> : null}
    </header>
    {rail}
    <div className={`shell-frame__content app-layout ${layoutClassName}`}>{children}</div>
  </div>;
}
