// @vitest-environment jsdom
import { createContext } from 'preact';
import { useCallback, useContext, useState } from 'preact/hooks';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from './helpers/dom';
import { AppFrame } from '../ui/src/app-frame';
import { useNativeWindowPresentation } from '../ui/src/native-window-presentation';
import { getNativeWindowCapabilities, startDesktopWindowDrag, toggleDesktopWindowZoom } from '../ui/src/api';

vi.mock('../ui/src/api', async importOriginal => ({
  ...await importOriginal<typeof import('../ui/src/api')>(),
  getNativeWindowCapabilities: vi.fn(),
  startDesktopWindowDrag: vi.fn(),
  toggleDesktopWindowZoom: vi.fn(),
}));

const root = document.documentElement;
/** What the native host's scripts set on the root: its identity before the page runs, then each placement it reports. */
function nativeHost() { root.setAttribute('data-shell-host', 'native'); }
function reportControls(controls: { kind: 'overlay'; reservation: number } | { kind: 'none' }) {
  root.setAttribute('data-shell-window-controls', controls.kind);
  root.style.setProperty('--shell-window-controls-reservation', `${controls.kind === 'overlay' ? controls.reservation : 0}px`);
}
beforeEach(() => {
  vi.mocked(getNativeWindowCapabilities).mockReset().mockResolvedValue({ liquidGlassRegular: false });
  vi.mocked(startDesktopWindowDrag).mockReset().mockResolvedValue(undefined);
  vi.mocked(toggleDesktopWindowZoom).mockReset().mockResolvedValue(undefined);
});
import { AppShellProvider, type AppShellContextValue, type AppRightSidebarDescriptor } from '../ui/src/app-shell';
import { DetailPaneHeader } from '../ui/src/components/shared/DetailPaneHeader';
import { DetailPaneShell } from '../ui/src/components/shared/DetailPaneShell';

const Selection = createContext('');
function HeaderAction({ onChoose }: { onChoose(value: string): void }) {
  const selected = useContext(Selection);
  return <button onClick={() => onChoose(selected)}>Choose current item</button>;
}
function Harness() {
  const { windowControls, liquidGlassRegular } = useNativeWindowPresentation();
  const [route, setRoute] = useState('chat');
  const [revision, setRevision] = useState(0);
  const [chosen, setChosen] = useState('');
  const [open, setOpen] = useState(true);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [owners, setOwners] = useState(0);
  const registerFrameHeader = useCallback(() => { setOwners(n => n + 1); return () => setOwners(n => n - 1); }, []);
  const descriptor: AppRightSidebarDescriptor = { id: 'test', kind: 'panel', title: 'Preview', ariaLabel: 'Preview', open, width: 300, content: null, onOpenChange: setOpen, onWidthChange: () => undefined };
  const context: AppShellContextValue = { active: true, frameHeaderHost: host, registerFrameHeader, rightSidebar: descriptor, registerRightSidebar: () => () => undefined, updateRightSidebar: () => undefined, registerInitialRouteLoad: () => undefined, setViewSidebarWidth: () => undefined };
  return <>
    <button onClick={() => setRoute(route === 'chat' ? 'issue' : 'chat')}>Switch route</button>
    <button onClick={() => setRevision(n => n + 1)}>Reconcile</button>
    <span aria-label="Liquid Glass available">{String(liquidGlassRegular)}</span>
    <span aria-label="Window controls">{windowControls.kind === 'overlay' ? `overlay ${windowControls.reservation}` : 'none'}</span>
    <output aria-label="Chosen item">{chosen}</output>
    <AppFrame navigation={{ canBack: true, canForward: true, href: '', entryId: 'fixture', revision: 0, back: () => window.history.back(), forward: () => window.history.forward() }} rail={null} headerHostRef={setHost} hasMainHeader={owners > 0} viewSidebarAvailable={false} viewSidebarOpen={false} onViewSidebarToggle={() => undefined} rightSidebar={descriptor} rightSidebarOpen={open} onRightSidebarOpenChange={setOpen}>
      <section hidden={route !== 'chat'}>
        <AppShellProvider value={{ ...context, active: route === 'chat' }}>
          <Selection.Provider value={`selected-${revision}`}>
            <DetailPaneShell headerPlacement="frame" header={<DetailPaneHeader variant="compact" title="Current conversation" menu={<HeaderAction onChoose={setChosen} />} />}>
              <textarea aria-label="Draft" />
              <div role="region" aria-label="Transcript" style={{ overflow: 'auto', height: 30 }}><div style={{ height: 900 }} /></div>
              <DetailPaneShell presentation="sidebar" header={<DetailPaneHeader variant="compact" title="Nested inspector" />}>Nested content</DetailPaneShell>
            </DetailPaneShell>
          </Selection.Provider>
        </AppShellProvider>
      </section>
      <section hidden={route !== 'issue'}><AppShellProvider value={{ ...context, active: route === 'issue' }}>
        <DetailPaneShell header={<DetailPaneHeader variant="standard" identity={{ displayRef: '123', canonicalRef: '123' }} title="Current issue" />}>Issue content</DetailPaneShell>
      </AppShellProvider></section>
    </AppFrame>
  </>;
}
afterEach(() => {
  cleanup();
  root.removeAttribute('data-shell-host');
  root.removeAttribute('data-shell-window-controls');
  root.style.removeProperty('--shell-window-controls-reservation');
  vi.restoreAllMocks();
});

it('keeps the active primary header connected to its view and preserves mounted view intent', async () => {
  render(<Harness />);
  expect(screen.getByLabelText('Window controls').textContent).toBe('none');
  const bar = screen.getByRole('banner', { name: 'Application controls' });
  await waitFor(() => expect(within(bar).getByRole('heading', { name: 'Current conversation' })).toBeTruthy());
  expect(within(bar).queryByRole('heading', { name: 'Nested inspector' })).toBeNull();
  const draft = screen.getByRole('textbox', { name: 'Draft' });
  fireEvent.input(draft, { target: { value: 'Unsent work' } });
  const transcript = screen.getByRole('region', { name: 'Transcript' });
  transcript.scrollTop = 90;
  fireEvent.click(screen.getByRole('button', { name: 'Reconcile' }));
  fireEvent.click(within(bar).getByRole('button', { name: 'Choose current item' }));
  expect(screen.getByRole('status', { name: 'Chosen item' }).textContent).toBe('selected-1');
  fireEvent.click(screen.getByRole('button', { name: 'Switch route' }));
  await waitFor(() => expect(within(bar).queryByRole('heading', { name: 'Current conversation' })).toBeNull());
  expect(screen.getByRole('heading', { name: 'Current issue' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Switch route' }));
  await waitFor(() => expect(within(bar).getByRole('heading', { name: 'Current conversation' })).toBeTruthy());
  expect(screen.getByRole('textbox', { name: 'Draft' })).toBe(draft);
  expect((draft as HTMLTextAreaElement).value).toBe('Unsent work');
  expect(transcript.scrollTop).toBe(90);
});

it('retains the focused dock toggle while its open state changes', async () => {
  render(<Harness />);
  const toggle = screen.getByRole('button', { name: 'Hide Preview' });
  toggle.focus();
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Show Preview' })).toBe(toggle));
  expect(document.activeElement).toBe(toggle);
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Hide Preview' })).toBe(toggle));
  expect(document.activeElement).toBe(toggle);
});


it('drags and zooms the native window from the bar outside its controls, and not in a browser', async () => {
  const pressBar = (target: Element, clicks: 1 | 2) => {
    fireEvent.mouseDown(target, { button: 0, detail: clicks, clientX: 300, clientY: 20 });
    fireEvent.mouseUp(target, { button: 0, detail: clicks, clientX: 300, clientY: 20 });
  };
  const browser = render(<Harness />);
  pressBar(screen.getByRole('banner', { name: 'Application controls' }), 1);
  expect(startDesktopWindowDrag).not.toHaveBeenCalled();
  browser.unmount();
  nativeHost();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(getNativeWindowCapabilities).mockRejectedValue(new Error('Capability read unavailable'));
  render(<Harness />);
  const bar = screen.getByRole('banner', { name: 'Application controls' });
  const back = within(bar).getByRole('button', { name: 'Back' });
  await waitFor(() => expect(errors).toHaveBeenCalledOnce());
  pressBar(bar, 1);
  expect(startDesktopWindowDrag).toHaveBeenCalledOnce();
  pressBar(back, 1);
  expect(startDesktopWindowDrag).toHaveBeenCalledOnce();
  pressBar(bar, 1); pressBar(bar, 2);
  expect(toggleDesktopWindowZoom).toHaveBeenCalledOnce();
  expect(within(bar).getByRole('button', { name: 'Back' })).toBe(back);
});

it('follows the host through fullscreen entry and exit while preserving the frame and view intent', async () => {
  nativeHost();
  reportControls({ kind: 'overlay', reservation: 95 });
  vi.mocked(getNativeWindowCapabilities).mockResolvedValue({ liquidGlassRegular: true });
  const view = render(<Harness />);
  const bar = screen.getByRole('banner', { name: 'Application controls' });
  const back = within(bar).getByRole('button', { name: 'Back' });
  const draft = screen.getByRole('textbox', { name: 'Draft' });
  fireEvent.input(draft, { target: { value: 'Unsent native work' } });
  expect(screen.getByLabelText('Window controls').textContent).toBe('overlay 95');
  await waitFor(() => expect(root.dataset.nativeGlass).toBe('regular'));
  expect(screen.getByLabelText('Liquid Glass available').textContent).toBe('true');
  reportControls({ kind: 'none' });
  await waitFor(() => expect(screen.getByLabelText('Window controls').textContent).toBe('none'));
  expect(within(bar).getByRole('button', { name: 'Back' })).toBe(back);
  reportControls({ kind: 'overlay', reservation: 95 });
  await waitFor(() => expect(screen.getByLabelText('Window controls').textContent).toBe('overlay 95'));
  expect(screen.getByRole('banner', { name: 'Application controls' })).toBe(bar);
  expect((screen.getByRole('textbox', { name: 'Draft' }) as HTMLTextAreaElement).value).toBe('Unsent native work');
  view.unmount();
  expect(root.hasAttribute('data-native-glass')).toBe(false);
});

it('keeps the logo decorative and history controls connected to browser history', () => {
  const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
  const forward = vi.spyOn(window.history, 'forward').mockImplementation(() => {});
  render(<Harness />);
  const bar = screen.getByRole('banner', { name: 'Application controls' });
  const backButton = within(bar).getByRole('button', { name: 'Back' });
  const forwardButton = within(bar).getByRole('button', { name: 'Forward' });
  expect(backButton.previousElementSibling?.getAttribute('aria-hidden')).toBe('true');
  expect(backButton.previousElementSibling?.getAttribute('tabindex')).toBeNull();
  fireEvent.click(backButton);
  fireEvent.click(forwardButton);
  expect(back).toHaveBeenCalledOnce();
  expect(forward).toHaveBeenCalledOnce();
});
