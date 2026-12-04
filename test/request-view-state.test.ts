// @vitest-environment jsdom
import { render, mainInstance } from './helpers/ui-workspace-fixture';

import { screen, fireEvent, waitFor, cleanup } from './helpers/dom.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { bindRequestUiOperations } from './helpers/request-ui-fixture';

beforeEach(() => {
  window.localStorage.clear();
  bindRequestUiOperations(mainInstance);
});
import { RequestQueueView } from '../ui/src/views/request';
import { rememberEntityRoute } from '../ui/src/query/entityRoute';

function routedRequest(id: string): string {
  rememberEntityRoute('request', id, { id });
  return id;
}

describe('RequestQueueView', () => {

  it('retains a finalized active-filter selection until another request is selected', async () => {
    const completed = {
      id: 'req-retained-final', title: 'Retained final request', type: 'merge', repo: 'mandible',
      base_branch: 'main', head_branch: 'feature/retained', status: 'pending',
      diff_summary: '', spec_content: '', output: '',
    };
    const pending = {
      id: 'req-next', title: 'Next request', type: 'merge', repo: 'mandible',
      base_branch: 'main', head_branch: 'feature/next', status: 'pending',
      diff_summary: '', spec_content: '', output: '',
    };
    const view = render(createElement(RequestQueueView, {
      queue: [completed, pending], outputs: {}, entityRef: routedRequest(completed.id),
      onApprove: () => undefined, onReject: () => undefined,
    }));
    fireEvent.input(screen.getByLabelText('Search requests'), { target: { value: 'queue:active' } });
    await waitFor(() => expect(document.querySelector('[data-sidebar-item="req-retained-final"]')?.getAttribute('aria-current')).toBe('true'));
    view.rerender(createElement(RequestQueueView, {
      queue: [{ ...completed, status: 'completed' }, pending], outputs: {}, entityRef: routedRequest(completed.id),
      onApprove: () => undefined, onReject: () => undefined,
    }));

    await waitFor(() => expect(document.querySelector('[data-sidebar-item="req-retained-final"]')).toBeTruthy());
    expect(window.sessionStorage.getItem('mandible.request.retained-finalized-selection')).toBe(completed.id);
    fireEvent.click(document.querySelector('[data-sidebar-item="req-next"]') as Element);
    await waitFor(() => expect(document.querySelector('[data-sidebar-item="req-retained-final"]')).toBeNull());
    expect(window.sessionStorage.getItem('mandible.request.retained-finalized-selection')).toBeNull();
  });

  it('clears finalized retention when a new deep link selects another request', async () => {
    const finalized = { id: 'req-deep-final', title: 'Deep final', repo: 'mandible', status: 'pending' };
    const next = { id: 'req-deep-next', title: 'Deep next', repo: 'mandible', status: 'pending' };
    const view = render(createElement(RequestQueueView, {
      queue: [finalized, next], outputs: {}, entityRef: routedRequest(finalized.id),
      onApprove: () => undefined, onReject: () => undefined,
    }));
    view.rerender(createElement(RequestQueueView, {
      queue: [{ ...finalized, status: 'completed' }, next], outputs: {}, entityRef: routedRequest(finalized.id),
      onApprove: () => undefined, onReject: () => undefined,
    }));
    await waitFor(() => expect(window.sessionStorage.getItem('mandible.request.retained-finalized-selection')).toBe(finalized.id));

    view.rerender(createElement(RequestQueueView, {
      queue: [{ ...finalized, status: 'completed' }, next], outputs: {}, entityRef: routedRequest(next.id),
      onApprove: () => undefined, onReject: () => undefined,
    }));

    await waitFor(() => expect(window.sessionStorage.getItem('mandible.request.retained-finalized-selection')).toBeNull());
    expect(document.querySelector('[data-sidebar-item="req-deep-next"]')?.getAttribute('aria-current')).toBe('true');
  });

  it('clears finalized retention on filter-driven selection without losing All-filter history', async () => {
    const finalized = { id: 'req-filter-final', title: 'Filter final', repo: 'mandible', status: 'pending' };
    const next = { id: 'req-filter-next', title: 'Filter next', repo: 'mandible', status: 'pending' };
    const view = render(createElement(RequestQueueView, {
      queue: [finalized, next], historyQueue: [], outputs: {}, entityRef: routedRequest(finalized.id),
      onApprove: () => undefined, onReject: () => undefined,
    }));
    view.rerender(createElement(RequestQueueView, {
      queue: [{ ...finalized, status: 'completed' }, next],
      historyQueue: [{ ...finalized, status: 'completed' }],
      outputs: {}, entityRef: routedRequest(finalized.id),
      onApprove: () => undefined, onReject: () => undefined,
    }));
    await waitFor(() => expect(window.sessionStorage.getItem('mandible.request.retained-finalized-selection')).toBe(finalized.id));

    fireEvent.input(screen.getByLabelText('Search requests'), {
      target: { value: 'Filter next' },
    });
    await waitFor(() => expect(document.querySelector('[data-sidebar-item="req-filter-next"]')?.getAttribute('aria-current')).toBe('true'));
    expect(window.sessionStorage.getItem('mandible.request.retained-finalized-selection')).toBeNull();

    fireEvent.input(screen.getByLabelText('Search requests'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Advanced request filters' }));
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(document.querySelector('[data-sidebar-item="req-filter-final"]')).toBeTruthy());
  });

  it('lists active requests until the user chooses all, keeps that choice across a remount, and filters a merge that needed no approval by kind and state', async () => {
    const landed = { id: 'req-ungated', title: 'Ungated merge', type: 'merge', repo: 'mandible', status: 'completed',
      approval_required: false, exit_code: 0, created_at: 3, resolved_at: 4 };
    const running = { id: 'req-ungated-running', title: 'Ungated merge landing', type: 'merge', repo: 'mandible', status: 'pending',
      approval_required: false, created_at: 2 };
    const waiting = { id: 'req-force', title: 'Force push', type: 'force-push', repo: 'mandible', status: 'pending',
      approval_required: true, created_at: 1 };
    const view = () => render(createElement(RequestQueueView, {
      queue: [running, waiting], historyQueue: [landed], outputs: {}, entityRef: null,
      onApprove: () => undefined, onReject: () => undefined,
    }));
    view();
    const rows = () => [...document.querySelectorAll<HTMLElement>('[data-sidebar-item]')].map((row) => row.dataset.sidebarItem);
    await waitFor(() => expect(rows()).toEqual(['req-force', 'req-ungated-running']));
    const search = () => screen.getByLabelText('Search requests');
    fireEvent.input(search(), { target: { value: 'queue:all' } });
    await waitFor(() => expect(rows()).toEqual(['req-force', 'req-ungated-running', 'req-ungated']));
    cleanup();
    view();
    await waitFor(() => expect(rows()).toEqual(['req-force', 'req-ungated-running', 'req-ungated']));
    fireEvent.input(search(), { target: { value: 'type:merge status:completed' } });
    await waitFor(() => expect(rows()).toEqual(['req-ungated']));
    fireEvent.input(search(), { target: { value: 'type:force-push' } });
    await waitFor(() => expect(rows()).toEqual(['req-force']));
  });

  it('keeps canonical approval Description references navigable and authored HTML inert', () => {
    render(
      createElement(RequestQueueView, {
        queue: [{
          id: 'req-canonical-markdown',
          title: 'Canonical Markdown request',
          repo: 'mandible',
          base: 'main',
          head: 'feature/canonical-markdown',
          status: 'pending',
          commit_message: 'Ship **structured prose** with [artifact:bbbbbbbbbbbb].\n\n<script>window.compromised = true</script>',
          commit_message_digest: 'a'.repeat(64),
        }],
        outputs: {},
        selectedRequestId: 'req-canonical-markdown',
        onApprove: () => undefined,
        onReject: () => undefined,
      }),
    );

    expect(screen.getByRole('link', { name: 'artifact:bbbbbbbbbbbb' }).getAttribute('href')).toMatch(/^\/artifact.*bbbbbbbbbbbb/);
    expect(screen.getByRole('textbox', { name: 'Request description' }).querySelector('script')).toBeNull();
    expect((window as { compromised?: boolean }).compromised).toBeUndefined();
  });

  it('shows a spec stored by an older request as sanitized read-only Markdown', () => {
    const multilineSpec = [
      '# Intent',
      '',
      'Keep **review prose** readable.',
      '',
      '## Scope',
      '',
      '- Preserve paragraphs and lists.',
      '- Reuse the Request Markdown renderer.',
      '',
      '```text',
      'bun run typecheck',
      '```',
      '',
      '<img src=x onerror="window.compromised = true">',
    ].join('\n');
    render(
      createElement(RequestQueueView, {
        queue: [{
          id: 'req-multiline-spec',
          title: 'Multiline specification',
          repo: 'mandible',
          base: 'main',
          head: 'feature/multiline-spec',
          status: 'pending',
          spec_content: multilineSpec,
        }],
        outputs: {},
        selectedRequestId: 'req-multiline-spec',
        onApprove: () => undefined,
        onReject: () => undefined,
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: /Specification/ }));
    expect(screen.getByRole('heading', { name: 'Intent' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Scope' })).toBeTruthy();
    expect(screen.getByText('review prose').tagName).toBe('STRONG');
    const image = document.querySelector('img[src="x"]');
    expect(image).toBeTruthy();
    expect(image?.hasAttribute('onerror')).toBe(false);

    cleanup();
    render(
      createElement(RequestQueueView, {
        queue: [{
          id: 'req-legacy-spec',
          title: 'Legacy specification',
          repo: 'mandible',
          status: 'pending',
          spec_content: 'Intent: keep this exact one-line specification.',
        }],
        outputs: {},
        selectedRequestId: 'req-legacy-spec',
        onApprove: () => undefined,
        onReject: () => undefined,
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: /Specification/ }));
    expect(screen.getByText('Intent: keep this exact one-line specification.')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /keep this exact/ })).toBeNull();
  });
});

