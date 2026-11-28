import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { SidebarItemBadge, SidebarItemPinAction, SidebarItemRow } from '../../../ui/src/components/shared/SidebarItemRow';

const TITLE = 'A conversation title long enough to be truncated by the row';

function Rows({ selected }: { selected: string | null }): JSX.Element {
  const pin = <SidebarItemPinAction label={TITLE} pressed={false} onPress={() => {}} />;
  return (
    <aside className="view-sidebar" style={{ width: '320px' }}>
      <div data-row="provider">
        <SidebarItemRow label={TITLE} selectionLabel="provider" provider={{ label: 'Claude', mark: 'anthropic' }}
          actions={pin} selected={selected === 'provider'} onSelect={() => render('provider')} />
      </div>
      <div data-row="plain">
        <SidebarItemRow label={TITLE} selectionLabel="plain" actions={pin}
          selected={selected === 'plain'} onSelect={() => render('plain')} />
      </div>
      <div data-row="badged">
        <SidebarItemRow label={TITLE} selectionLabel="badged" actions={pin}
          badges={<SidebarItemBadge>Merge</SidebarItemBadge>}
          selected={selected === 'badged'} onSelect={() => render('badged')} />
      </div>
    </aside>
  );
}

const root = createRoot(document.getElementById('host')!);

function render(selected: string | null): void {
  flushSync(() => root.render(<Rows selected={selected} />));
}

render(null);
