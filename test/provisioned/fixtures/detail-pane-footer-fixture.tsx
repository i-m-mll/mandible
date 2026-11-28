import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ActivityIndicator } from '@window-shell/react/indicators';
import { DetailPaneFooter, type DetailPaneFooterTab } from '../../../ui/src/components/shared/DetailPaneFooter';
import { Icon } from '../../../ui/src/components/icons/Icon';

const TABS: DetailPaneFooterTab[] = [
  { id: 'acceptance', label: 'Acceptance', icon: <Icon name="stateDone" />, summary: <><ActivityIndicator label="Running" />4:12</>, panel: <p>Phases</p> },
  { id: 'actions', label: 'Actions on merge', icon: <Icon name="stateWaiting" />, summary: '3', panel: <p>Actions</p> },
  { id: 'prerequisites', label: 'Prerequisites', icon: <Icon name="stateBlocked" />, summary: '1/2', panel: <p>Prerequisites</p> },
];

const CONTROLS = <>
  <button type="button" className="btn btn--success">Approve</button>
  <button type="button" className="btn btn--ghost">Return</button>
  <button type="button" className="btn btn--danger">Reject</button>
</>;

let root: Root | null = null;

declare global {
  interface Window {
    footerFixture: { mount(width: number): void; unmount(): void; resize(width: number): void };
  }
}

const host = document.getElementById('host')!;

window.footerFixture = {
  mount(width) {
    host.style.width = `${width}px`;
    root = createRoot(host);
    flushSync(() => root!.render(<DetailPaneFooter view="fixture" tabs={TABS} controls={CONTROLS} />));
  },
  unmount() {
    root?.unmount();
    root = null;
  },
  resize(width) {
    host.style.width = `${width}px`;
  },
};
