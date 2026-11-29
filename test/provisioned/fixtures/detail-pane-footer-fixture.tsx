import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { DetailPaneFooter, type DetailPaneFooterTab } from '../../../ui/src/components/shared/DetailPaneFooter';
import { STATES } from '../../../ui/src/components/shared/status';

const TABS: DetailPaneFooterTab[] = [
  { id: 'acceptance', label: 'Acceptance', icon: 'stateDone', summary: { state: STATES.step.running, text: '4:12' }, panel: <p>Phases</p> },
  { id: 'actions', label: 'Actions on merge', icon: 'stateWaiting', summary: { text: '3' }, panel: <p>Actions</p> },
  { id: 'prerequisites', label: 'Prerequisites', icon: 'stateBlocked', summary: { state: STATES.step.warning, text: '1/2' }, panel: <p>Prerequisites</p> },
];

const CONTROLS = <>
  <button type="button" className="btn btn--success">Approve</button>
  <button type="button" className="btn btn--ghost">Return</button>
  <button type="button" className="btn btn--danger">Reject</button>
</>;

let root: Root | null = null;

declare global {
  interface Window {
    footerFixture: { mount(width: number, empty?: readonly string[]): void; unmount(): void; resize(width: number): void };
  }
}

const host = document.getElementById('host')!;

window.footerFixture = {
  mount(width, empty = []) {
    host.style.width = `${width}px`;
    root = createRoot(host);
    const tabs = TABS.map((tab): DetailPaneFooterTab => empty.includes(tab.id) ? { id: tab.id, label: tab.label, icon: tab.icon, empty: true } : tab);
    flushSync(() => root!.render(<DetailPaneFooter view="fixture" tabs={tabs} controls={CONTROLS} />));
  },
  unmount() {
    root?.unmount();
    root = null;
  },
  resize(width) {
    host.style.width = `${width}px`;
  },
};
