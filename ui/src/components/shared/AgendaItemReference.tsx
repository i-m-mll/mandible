import { useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { entityHref } from '../../../../src/app-routes';
import type { AgendaItem } from '../../../../src/contracts';
import { AGENDA_ITEM_REFERENCE_TAG, resolveResourceRef } from '../../resource-refs';
import { acquireSharedSse } from '../../sse-shared';
import { IssueReferenceRow } from './IssuePill';
import { agendaItemState } from './status';

type ResolvedItem = Pick<AgendaItem, 'id' | 'short_id' | 'kind' | 'title' | 'state'>;

/**
 * An `agenda-item:<id>` reference as a row: the item's state and kind, its short id and its title, read when it mounts
 * and again whenever an agenda changes. It opens the item's page. A ref that names no item renders verbatim.
 */
export function AgendaItemReference({ itemRef }: { itemRef: string }): JSX.Element {
  const [resolved, setResolved] = useState<{ ref: string; item: ResolvedItem | null } | null>(null);

  useEffect(() => {
    let controller: AbortController | null = null;
    const load = () => {
      controller?.abort();
      const current = controller = new AbortController();
      resolveResourceRef(`agenda-item:${itemRef}`, { signal: current.signal })
        .then((result) => {
          if (current.signal.aborted) return;
          setResolved({ ref: itemRef, item: result.status === 'resolved' ? result.entity as unknown as ResolvedItem : null });
        })
        .catch(() => {
          if (!current.signal.aborted) setResolved({ ref: itemRef, item: null });
        });
    };
    load();
    const events = acquireSharedSse();
    events.on('agenda:changed', load);
    events.connect();
    return () => {
      controller?.abort();
      events.close();
    };
  }, [itemRef]);

  const item = resolved?.ref === itemRef ? resolved.item : undefined;
  if (item) {
    return (
      <IssueReferenceRow
        href={entityHref('agenda-item', item.short_id)}
        label={item.short_id}
        title={item.title}
        state={agendaItemState(item.kind, item.state.status)}
        compact
      />
    );
  }
  return (
    <a
      className={`issue-reference-row issue-reference-row--compact${item === null ? ' issue-pill--unresolved' : ''}`}
      href={entityHref('agenda-item', itemRef)}
    >
      <span className="issue-pill issue-pill__id">{`agenda-item:${itemRef}`}</span>
    </a>
  );
}

/**
 * Defines the `AGENDA_ITEM_REFERENCE_TAG` element: connected, it renders `AgendaItemReference` for its `data-ref` in
 * place of its children; disconnected for longer than the current task, it unmounts.
 */
export function defineAgendaItemReferenceElement(): void {
  if (typeof customElements === 'undefined' || customElements.get(AGENDA_ITEM_REFERENCE_TAG)) return;
  customElements.define(AGENDA_ITEM_REFERENCE_TAG, class extends HTMLElement {
    private root: Root | null = null;
    private detached = false;

    connectedCallback() {
      this.detached = false;
      const itemRef = this.dataset.ref;
      if (this.root || !itemRef) return;
      this.replaceChildren();
      this.root = createRoot(this);
      this.root.render(<AgendaItemReference itemRef={itemRef} />);
    }

    // React may remove the element while it commits, when a root may not unmount synchronously.
    disconnectedCallback() {
      this.detached = true;
      queueMicrotask(() => {
        if (!this.detached) return;
        this.root?.unmount();
        this.root = null;
      });
    }
  });
}
