import { Icon } from './components/icons/Icon';
import { commandControl, useEffectiveCommand, type MandibleCommand } from './commands';
import { type ReactNode, type Ref, useLayoutEffect, useRef, type CSSProperties } from 'react';
import { chromeAppearanceFrameStyles, type ChromeAppearanceThemes } from './chrome-appearance';

import { AppRightSidebarToggleButton } from './app-shell';
import '@window-shell/browser/titlebar.css';
import './styles/app-frame.css';

export function AppFrame({ commands, chromeAppearance, rail, layoutClassName = '', children, headerHostRef, rightHeaderHostRef, hasMainHeader, viewSidebarOpen, viewSidebarAvailable, rightSidebarAvailable, rightSidebarOpen, rightToggleRef, onNavigationWidthChange }: {
  commands: Readonly<Record<'back' | 'forward' | 'viewSidebar' | 'rightSidebar', MandibleCommand>>;
  chromeAppearance?: Readonly<ChromeAppearanceThemes>;
  rail: ReactNode;
  layoutClassName?: string;
  children: ReactNode;
  headerHostRef: Ref<HTMLDivElement>;
  /** Hosts the right sidebar's upper tab line while the sidebar is open. */
  rightHeaderHostRef: Ref<HTMLDivElement>;
  hasMainHeader: boolean;
  viewSidebarOpen: boolean;
  viewSidebarAvailable: boolean;
  rightSidebarAvailable: boolean;
  rightSidebarOpen: boolean;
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
      const padding = Number.parseFloat(getComputedStyle(element).paddingInlineEnd) || 0;
      onNavigationWidthChange(Math.ceil(right - left + padding));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const control of element.children) observer.observe(control);
    measure();
    return () => observer.disconnect();
  }, [onNavigationWidthChange, viewSidebarAvailable]);
  const back = useEffectiveCommand(commands.back);
  const forward = useEffectiveCommand(commands.forward);
  const viewSidebar = useEffectiveCommand(commands.viewSidebar);
  const rightSidebarCommand = useEffectiveCommand(commands.rightSidebar);
  return <div data-preview-typography={chromeAppearance ? 'absolute' : undefined} style={chromeAppearanceFrameStyles(chromeAppearance) as CSSProperties} className={`shell-frame app-frame${hasMainHeader ? ' app-frame--main-header' : ''}${viewSidebarOpen ? ' app-frame--left-open' : ''}${rightSidebarOpen ? ' app-frame--right-open' : ''}`}>
    <header className="shell-frame__bar app-frame__bar" aria-label="Application controls" data-app-surface="chrome" data-shell-drag-region>
      <div className="shell-titlebar__leading app-frame__navigation" ref={navigationRef}>
        <span className="shell-titlebar__logo" aria-hidden="true"><span className="app-header__logo" style={{ '--app-header-logo-image': 'url("/header-logo.svg")' } as CSSProperties} /></span>
        <button type="button" className="app-frame__button app-frame__history-button" {...commandControl(back)}><Icon name="historyBack" /></button>
        <button type="button" className="app-frame__button app-frame__history-button" {...commandControl(forward)}><Icon name="historyForward" /></button>
        {viewSidebarAvailable ? <button type="button" className="app-frame__button" aria-pressed={viewSidebarOpen} {...commandControl(viewSidebar)}><Icon name="viewSidebar" size={18} /></button> : null}
      </div>
      <div className="shell-frame__cell app-frame__main-header" data-separated={hasMainHeader || undefined} ref={headerHostRef} />
      {rightSidebarAvailable ? <div className="shell-frame__cell app-frame__right" data-separated={hasMainHeader || rightSidebarOpen || undefined}>
        <div className="app-frame__right-header" ref={rightHeaderHostRef} hidden={!rightSidebarOpen} />
        <AppRightSidebarToggleButton command={rightSidebarCommand} buttonRef={rightToggleRef} open={rightSidebarOpen} />
      </div> : null}
    </header>
    {rail}
    <div className={`shell-frame__content app-layout ${layoutClassName}`}>{children}</div>
  </div>;
}
