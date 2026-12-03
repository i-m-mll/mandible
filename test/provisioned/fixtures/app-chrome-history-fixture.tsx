import { frameCommands } from '../../helpers/frame-commands';
import { createRoot } from 'react-dom/client';
import { flushSync, createPortal } from 'react-dom';
import { useState } from 'react';
import { AppFrame } from '../../../ui/src/app-frame';
import { appHistory } from '../../../ui/src/app-history';
import { useAppHistory } from '../../../ui/src/hooks/useAppHistory';
import { AppHoverTips, appTip } from '../../../ui/src/components/shared/AppHoverTips';
import { navigateRequestFile } from '../../../ui/src/views/request-review-navigation';
import { DEFAULT_REQUEST_CHANGE_BREAKDOWN_VIEW_STATE } from '../../../ui/src/views/request-change-breakdown-state';

const reloaded = sessionStorage.getItem('chrome-proof-reload') === 'yes';
if (!reloaded) {
  history.replaceState({ previousDocument: true }, '', '/bootstrap');
  history.pushState({ deepLink: true }, '', '/a');
}
function Fixture(): JSX.Element {
  const navigation = useAppHistory();
  const [header, setHeader] = useState<HTMLDivElement | null>(null);
  return <div className="app-shell"><AppHoverTips /><AppFrame commands={frameCommands({ navigation, viewSidebarOpen: true })} rail={<aside className="shell-frame__rail shell-scroll-rail app-rail" data-axis="y">
    <nav className="app-rail__nav"><div className="app-rail__group">
      {Array.from({ length: 18 }, (_, index) => <button key={index} className="app-rail__item" {...appTip('Rail', 'right')}>Rail</button>)}
    </div></nav>
    <nav className="app-rail__footer"><button className="app-rail__item" id="rail-footer-action">Settings</button></nav>
  </aside>}
    headerHostRef={setHeader} hasMainHeader viewSidebarAvailable viewSidebarOpen rightSidebarAvailable={false} rightSidebarOpen={false}>
    <aside className="view-sidebar"><span>Sidebar UI</span><input aria-label="Search" /></aside><main className="proof-main"><a id="app-link" href="/b"><span>App navigation</span></a><p>Selectable workspace content</p></main>
  </AppFrame>{header ? createPortal(<button {...appTip('Portaled action')} aria-label="Portaled action"><span>Action</span></button>, header) : null}</div>;
}
flushSync(() => createRoot(document.getElementById('root')!).render(<Fixture />));
const assert = (condition: unknown, label: string) => { if (!condition) throw new Error(label); };
const wait = () => new Promise<void>(resolve => setTimeout(resolve, 0));
async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) { if (predicate()) return; await wait(); }
  throw new Error(label);
}
/** The shell's title-bar geometry, asserted with the same numbers in every app that uses it. */
async function titleBarGeometry(): Promise<void> {
  await document.querySelector<HTMLImageElement>('.shell-titlebar__logo > img')!.decode();
  const root = document.documentElement;
  const close = (actual: number, expected: number, tolerance: number, label: string) =>
    assert(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} is not ${expected}`);
  const measure = () => {
    const bar = document.querySelector('.app-frame__bar')!.getBoundingClientRect();
    const rail = document.querySelector('.app-rail')!.getBoundingClientRect();
    const box = document.querySelector('.shell-titlebar__logo')!.getBoundingClientRect();
    const logo = document.querySelector('.shell-titlebar__logo > .app-header__logo')!.getBoundingClientRect();
    const first = document.querySelector('.shell-titlebar__leading > button')!.getBoundingClientRect();
    const leftmost = Math.min(...Array.from(document.querySelectorAll('.app-frame__bar :is(button, .app-header__logo)'), element => element.getBoundingClientRect())
      .filter(rect => rect.width > 0).map(rect => rect.left));
    return { barHeight: bar.height, railCentre: rail.left + rail.width / 2, logoLeft: logo.left, logoCentre: logo.left + logo.width / 2,
      logoBoxRight: box.right, leftmost, firstLeft: first.left, offset: parseFloat(getComputedStyle(root).getPropertyValue('--shell-titlebar-offset')) };
  };
  const browser = measure();
  assert(browser.barHeight === 42, `title bar height ${browser.barHeight}`);
  close(browser.logoCentre, browser.railCentre, 0.5, 'logo centred over the rail');
  assert(browser.leftmost === browser.logoLeft, 'logo is the leftmost element of the bar');
  close(browser.firstLeft, browser.logoBoxRight + browser.offset, 0.05, 'first control follows the logo at the shell offset');
  root.dataset.shellWindowControls = 'overlay';
  root.style.setProperty('--shell-window-controls-reservation', '88px');
  await wait();
  const overlay = measure();
  close(overlay.logoLeft, 88, 0.05, 'logo follows the overlay reservation');
  close(overlay.firstLeft, overlay.logoBoxRight + overlay.offset, 0.05, 'first control follows the logo over the overlay');
  root.dataset.shellWindowControls = 'none';
  await wait();
  close(measure().logoCentre, browser.railCentre, 0.5, 'logo returns over the rail');
  root.removeAttribute('data-shell-window-controls');
  root.style.removeProperty('--shell-window-controls-reservation');
}
async function proof(): Promise<void> {
  const owner = appHistory();
  const back = document.querySelector<HTMLButtonElement>('[aria-label="Back"]')!;
  const forward = document.querySelector<HTMLButtonElement>('[aria-label="Forward"]')!;
  if (!reloaded) {
    assert(back.disabled && forward.disabled, 'fresh deep link must disable both directions despite prior browser entry');
    owner.back(); assert(location.pathname === '/a', 'app Back must not enter bootstrap');
    document.querySelector<HTMLElement>('#app-link span')!.click();
    await until(() => location.pathname === '/b' && !back.disabled, 'app anchor must route through owner');
    const firstB = owner.snapshot().entryId;
    owner.back(); owner.back();
    await until(() => location.pathname === '/a' && back.disabled, 'repeated Back must stop at known boundary');
    owner.forward(); await until(() => location.pathname === '/b', 'Forward must recover after guarded traversal');
    owner.push('/c');
    let changes = 0; const unsubscribe = owner.subscribe(() => changes++);
    history.back();
    await until(() => location.pathname === '/b' && !forward.disabled, 'browser Back must select known entry');
    await wait(); assert(changes === 1, 'browser Back must publish once'); unsubscribe();
    owner.forward(); await until(() => location.pathname === '/c' && forward.disabled, 'app Forward must traverse');
    owner.back(); await until(() => location.pathname === '/b', 'app Back must traverse');
    owner.push('/b');
    assert(owner.snapshot().entryId !== firstB && !owner.snapshot().canForward, 'repeated URL needs unique identity and push truncates Forward');
    const replacement = owner.snapshot().entryId;
    owner.replace('/d', { unrelated: 'preserved' });
    assert(owner.snapshot().entryId === replacement, 'replace must preserve position');
    owner.back(); await until(() => location.pathname === '/b', 'replace must not add entry');
    owner.forward(); await until(() => location.pathname === '/d', 'replacement remains traversable');
    navigateRequestFile('request', { oldPath: 'before.ts', newPath: 'after.ts' }, {
      requestId: 'request', breakdown: DEFAULT_REQUEST_CHANGE_BREAKDOWN_VIEW_STATE,
      description: { descriptionExpanded: false, referencesExpanded: true }, actions: { expanded: true, actionIds: ['a'] },
      showSpec: true, showDirtyNote: true, outerOffset: 123, itemOffsets: {},
    });
    assert(location.search.includes('view=diff') && history.state.unrelated === 'preserved', 'Request Diff must retain unrelated state');
    owner.back(); await until(() => location.search.includes('view=info'), 'Request Back must restore Info origin');
    assert(history.state.mandibleRequestReview.info.outerOffset === 123, 'Request origin payload must survive');
    sessionStorage.setItem('chrome-proof-reload', 'yes'); location.reload(); return;
  }
  await until(() => !back.disabled && !forward.disabled, 'refresh must restore both known directions');
  assert(location.search.includes('view=info') && history.state.mandibleRequestReview.info.outerOffset === 123, 'refresh must retain current selection and Request payload');
  const root = document.documentElement;
  const frame = document.querySelector('.app-frame')!;
  assert(getComputedStyle(frame).backgroundColor === 'rgb(34, 34, 34)', 'dark frame must use the shared chrome surface');
  assert(getComputedStyle(frame).getPropertyValue('--accent-fg').trim() === '#4da3ff', 'dark frame must use Mandible’s accent');
  root.dataset.theme = 'light';
  assert(getComputedStyle(frame).backgroundColor === 'rgb(242, 242, 242)', 'light frame must use the shared chrome surface');
  assert(getComputedStyle(frame).getPropertyValue('--accent-fg').trim() === '#0b63ce', 'light frame must use Mandible’s accent');
  delete root.dataset.theme;
  const portal = document.querySelector<HTMLButtonElement>('[aria-label="Portaled action"]')!;
  const initial = portal.getBoundingClientRect();
  portal.focus();
  await until(() => document.querySelector('[role="tooltip"]')?.textContent === 'Portaled action', 'focus must open shared fast portal tip');
  const tip = document.querySelector<HTMLElement>('[role="tooltip"]')!.getBoundingClientRect();
  assert(tip.left >= 0 && tip.right <= innerWidth && tip.top >= 0 && tip.bottom <= innerHeight, 'tooltip must stay inside viewport');
  assert(!portal.hasAttribute('title') && portal.getBoundingClientRect().left === initial.left, 'custom tip must not duplicate browser title or move layout');
  portal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => !document.querySelector('[role="tooltip"]'), 'Escape must dismiss tip');
  assert(getComputedStyle(document.querySelector('.app-frame__bar')!).userSelect === 'none', 'top bar must not select');
  assert(getComputedStyle(document.querySelector('.app-rail')!).userSelect === 'none', 'rail must not select');
  const rail = document.querySelector<HTMLElement>('.app-rail')!;
  const railItem = rail.querySelector<HTMLElement>('.app-rail__item')!;
  const footerAction = document.getElementById('rail-footer-action')!;
  assert(rail.scrollHeight > rail.clientHeight && getComputedStyle(rail).scrollbarWidth === 'none', 'short rail must scroll without a scrollbar');
  assert(railItem.getBoundingClientRect().height >= 32, 'short rail must retain the control size');
  footerAction.focus();
  assert(footerAction.getBoundingClientRect().bottom <= rail.getBoundingClientRect().bottom, 'keyboard focus must reach and reveal the footer');
  assert(getComputedStyle(document.querySelector('.view-sidebar')!).userSelect === 'none', 'view sidebar must not select');
  assert(getComputedStyle(document.querySelector('input')!).userSelect === 'text', 'editable fields remain selectable');
  assert(getComputedStyle(document.querySelector('.proof-main')!).userSelect !== 'none', 'workspace content remains selectable');
  history.pushState({ unknown: true }, '', '/unowned');
  owner.back();
  await until(() => back.disabled && forward.disabled, 'unknown entry must reset safe boundary');
  assert(location.pathname === '/unowned', 'controls must not escape an unknown boundary');
  back.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  await until(() => document.querySelector('[role="tooltip"]')?.textContent === 'Back', 'disabled Back must retain its hover tip');
  await titleBarGeometry();
  document.title = btoa(JSON.stringify({ ok: true, reload: true, titleBar: 'shared geometry', history: 'known entries only', tips: 'pointer/focus/portal', selection: 'chrome only' }));
}
void proof().catch(error => { document.title = 'proof-error:' + btoa(String(error?.stack ?? error)); });
