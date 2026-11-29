// @vitest-environment jsdom
// Spaces home sidebar tests (umbrella de56ffa, child 6a4a69a).
//
// Covers the cohesive Spaces-home interaction the sidebar owns: grouped tree
// render (project nodes, then spaces with no project, typed space lines), live
// filter/sort menu, foldable headers, drag-reorder persistence, the shared leading action typed create
// flow (including optional post-create seeding), selection navigation, and the
// sidebarHidden contract.

import { render, screen, cleanup, fireEvent, waitFor, within } from './helpers/dom.js';
import { treeBranch } from './helpers/sidebar-tree';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the seed POST so the SpaceSeedDialog mount path doesn't hit a daemon.
const seedSpace = vi.fn();
// The per-user sidebar order, as the daemon keeps it.
const savedOrder = vi.hoisted(() => ({
  current: { version: 1 as const, key: 'sidebar_order' as const, revision: 0, value: { pins: {}, briefingTopLevelIds: null, projectOrder: [] as string[], categories: {}, sorts: {} } },
}));
vi.mock('../ui/src/api', async (importActual) => {
  const actual = await importActual<typeof import('../ui/src/api')>();
  return {
    ...actual,
    seedSpace: (...args: unknown[]) => seedSpace(...args),
    listCanonicalProjects: async () => [],
    getSidebarOrderPreference: async () => savedOrder.current,
    updateSidebarOrderPreference: async (value: typeof savedOrder.current.value, revision: number) => {
      if (revision !== savedOrder.current.revision) throw new actual.ApiError('conflict', 409);
      savedOrder.current = { ...savedOrder.current, value, revision: revision + 1 };
      return savedOrder.current;
    },
  };
});

import { SpacesSidebar } from '../ui/src/views/spaces/SpacesSidebar';
import type { Space, SpaceGroup } from '../ui/src/api';

function makeSpace(
  id: string,
  title: string,
  projectId: string | null,
  defaultRenderer: Space['default_renderer'] = 'collection',
): Space {
  return {
    id,
    project_id: projectId,
    title,
    default_renderer: defaultRenderer,
    description: null,
    metadata: {},
    created_at: 0,
    updated_at: 0,
  };
}

function sampleGroups(): SpaceGroup[] {
  return [
    { project_id: null, project_key: null, project_name: null, spaces: [makeSpace('t1', 'Global notes', null, 'canvas')] },
    {
      project_id: 'proj-a',
      project_key: 'alpha',
      project_name: 'Alpha',
      spaces: [makeSpace('a1', 'Roadmap', 'proj-a', 'document'), makeSpace('a2', 'Backlog', 'proj-a')],
    },
    {
      project_id: 'proj-b',
      project_key: 'beta',
      project_name: 'Beta',
      spaces: [makeSpace('b1', 'Beta board', 'proj-b', 'board')],
    },
  ];
}

// This Node/jsdom build ships a localStorage stub whose setItem throws (the
// `--localstorage-file` warning). Install a working in-memory localStorage so
// the browser-local view-state (collapse + project order) round-trips like it
// does in a real browser.
function installMemoryLocalStorage(): void {
  const store = new Map<string, string>();
  const mem: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mem, configurable: true, writable: true });
}

beforeEach(() => {
  seedSpace.mockReset();
  installMemoryLocalStorage();
  savedOrder.current = { ...savedOrder.current, revision: 0, value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} } };
});

/** The project node headed `name`. */
const projectNode = (name: string) => treeBranch(screen.getByRole('button', { name: new RegExp(`^${name}`) }));
const projectNodeOrder = () => Array.from(screen.getByTestId('spaces-tree-scroll').querySelectorAll('.sidebar-group-node--folder .sidebar-group-node__heading'))
  .map((heading) => heading.textContent);

afterEach(() => {
  cleanup();
});

const spaceOrder = (group: ReturnType<typeof treeBranch>) =>
  group.getAllByText(/^(Backlog|Roadmap)$/).map((node) => node.textContent);

describe('SpacesSidebar render + grouping', () => {
  it('keeps pending reads quiet, preserves loaded rows on refresh and shows only confirmed emptiness', async () => {
    let finish!: (groups: SpaceGroup[]) => void;
    const loadGroups = vi.fn(() => new Promise<SpaceGroup[]>(resolve => { finish = resolve; }));
    const props = { onSelectSpace: vi.fn(), loadGroups };
    const view = render(<SpacesSidebar {...props} refreshToken={0} />);
    await waitFor(() => expect(loadGroups).toHaveBeenCalledTimes(1));
    const sidebar = screen.getByTestId('spaces-tree-scroll');
    expect(sidebar.querySelector('.sidebar-tree__empty')).toBeNull();
    finish(sampleGroups());
    await screen.findByText('Roadmap');
    view.rerender(<SpacesSidebar {...props} refreshToken={1} />);
    await waitFor(() => expect(loadGroups).toHaveBeenCalledTimes(2));
    expect(within(sidebar).getByText('Roadmap')).toBeTruthy();
    expect(sidebar.querySelector('.sidebar-tree__empty')).toBeNull();
    finish([]);
    await waitFor(() => expect(sidebar.querySelector('.sidebar-tree__empty')).not.toBeNull());
    expect(within(sidebar).queryByText('Roadmap')).toBeNull();
  });

  it('supplies the canonical project key when opening a project Space', async () => {
    const onSelectSpace = vi.fn();
    render(<SpacesSidebar onSelectSpace={onSelectSpace} loadGroups={vi.fn().mockResolvedValue(sampleGroups())} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Roadmap (Document)' }));
    expect(onSelectSpace).toHaveBeenCalledWith({
      projectId: 'proj-a',
      projectKey: 'alpha',
      spaceId: 'a1',
      renderer: null,
    });
  });
});

describe('SpacesSidebar live filter', () => {
  it('keeps search state while sorting from the standard menu and persists sort through reconciliation and remount', async () => {
    const loadGroups = vi.fn().mockResolvedValue(sampleGroups());
    const { rerender, unmount } = render(
      <SpacesSidebar refreshToken={0} onSelectSpace={vi.fn()} loadGroups={loadGroups} />,
    );
    await screen.findByText('Roadmap');

    const input = screen.getByTestId('spaces-filter-input') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'a' } });
    fireEvent.click(screen.getByRole('button', { name: 'Space filter and sort options' }));
    const sort = within(screen.getByRole('group', { name: 'Sort' }));
    fireEvent.click(sort.getByRole('button', { name: 'Title' }));
    expect(input.value).toBe('a');

    const alpha = projectNode('Alpha');
    expect(spaceOrder(alpha))
      .toEqual(['Backlog', 'Roadmap']);

    rerender(<SpacesSidebar refreshToken={1} onSelectSpace={vi.fn()} loadGroups={loadGroups} />);
    await waitFor(() => expect(loadGroups).toHaveBeenCalledTimes(2));
    expect((screen.getByTestId('spaces-filter-input') as HTMLInputElement).value).toBe('a');
    expect(spaceOrder(projectNode('Alpha')))
      .toEqual(['Backlog', 'Roadmap']);

    unmount();
    render(<SpacesSidebar onSelectSpace={vi.fn()} loadGroups={loadGroups} />);
    await screen.findByText('Roadmap');
    expect(spaceOrder(projectNode('Alpha')))
      .toEqual(['Backlog', 'Roadmap']);
    fireEvent.click(screen.getByRole('button', { name: 'Space filter and sort options' }));
    expect(within(screen.getByRole('group', { name: 'Sort' })).getByRole('button', { name: 'Title' }).getAttribute('aria-pressed')).toBe('true');
  });
});

describe('SpacesSidebar foldable headers', () => {
  it('preserves collapse intent across refresh reconciliation and remount', async () => {
    const loadGroups = vi.fn().mockResolvedValue(sampleGroups());
    const { rerender, unmount } = render(
      <SpacesSidebar refreshToken={0} onSelectSpace={vi.fn()} loadGroups={loadGroups} />,
    );
    await screen.findByText('Roadmap');

    fireEvent.click(screen.getByRole('button', { name: /^Alpha/ }));
    expect(screen.getByRole('button', { name: /^Alpha/ }).getAttribute('aria-expanded')).toBe('false');

    rerender(<SpacesSidebar refreshToken={1} onSelectSpace={vi.fn()} loadGroups={loadGroups} />);
    await waitFor(() => expect(loadGroups).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: /^Alpha/ }).getAttribute('aria-expanded')).toBe('false');

    unmount();
    render(<SpacesSidebar onSelectSpace={vi.fn()} loadGroups={loadGroups} />);
    expect(screen.getByRole('button', { name: /^Alpha/ }).getAttribute('aria-expanded')).toBe('false');
  });
});

describe('SpacesSidebar reorder', () => {
  it('reorders project nodes in the shared project order and keeps it across remount', async () => {
    const loadGroups = vi.fn().mockResolvedValue(sampleGroups());
    const { unmount } = render(<SpacesSidebar onSelectSpace={vi.fn()} loadGroups={loadGroups} />);
    await screen.findByText('Roadmap');
    expect(projectNodeOrder()).toEqual(['Alpha', 'Beta']);

    const headerA = screen.getByRole('button', { name: /^Alpha/ });
    await waitFor(() => expect(headerA.getAttribute('aria-keyshortcuts')).not.toBeNull());
    fireEvent.keyDown(headerA, { key: 'ArrowDown', ctrlKey: true, shiftKey: true });
    expect(projectNodeOrder()).toEqual(['Beta', 'Alpha']);
    await waitFor(() => expect(savedOrder.current.value.projectOrder).toEqual(['proj-b', 'proj-a']));

    unmount();
    render(<SpacesSidebar onSelectSpace={vi.fn()} loadGroups={vi.fn().mockResolvedValue(sampleGroups())} />);
    await screen.findByText('Roadmap');
    await waitFor(() => expect(projectNodeOrder()).toEqual(['Beta', 'Alpha']));
  });

  it('carries the order Spaces kept on its own into the shared project order', async () => {
    localStorage.setItem('spaces-tree:project-order', JSON.stringify(['proj-b', 'proj-a']));
    savedOrder.current = { ...savedOrder.current, value: { ...savedOrder.current.value, projectOrder: ['proj-z'] } };
    render(<SpacesSidebar onSelectSpace={vi.fn()} loadGroups={vi.fn().mockResolvedValue(sampleGroups())} />);
    await screen.findByText('Roadmap');

    await waitFor(() => expect(savedOrder.current.value.projectOrder).toEqual(['proj-z', 'proj-b', 'proj-a']));
    expect(projectNodeOrder()).toEqual(['Beta', 'Alpha']);
    expect(localStorage.getItem('spaces-tree:project-order')).toBeNull();
  });
});

describe('SpacesSidebar selection', () => {
  it('does not rewrite the route while its owning view is inactive', async () => {
    const onSelectSpace = vi.fn();
    render(
      <SpacesSidebar
        selectionActive={false}
        selectedSpaceId="missing"
        onSelectSpace={onSelectSpace}
        loadGroups={vi.fn().mockResolvedValue(sampleGroups())}
      />,
    );

    await screen.findByText('Global notes');
    expect(onSelectSpace).not.toHaveBeenCalled();
  });

  it('opens the first listed space when the route has no selection', async () => {
    const onSelectSpace = vi.fn();
    render(<SpacesSidebar onSelectSpace={onSelectSpace} loadGroups={vi.fn().mockResolvedValue(sampleGroups())} />);

    await waitFor(() => expect(onSelectSpace).toHaveBeenCalledWith({
      projectId: 'proj-a',
      projectKey: 'alpha',
      spaceId: 'a1',
      renderer: null,
    }));
  });
it('preserves an explicit absent space instead of choosing another loaded space', async () => {
    const onSelectSpace = vi.fn();
    render(<SpacesSidebar selectedSpaceId="missing" onSelectSpace={onSelectSpace} loadGroups={vi.fn().mockResolvedValue(sampleGroups())} />);
    await screen.findByText('Global notes');
    expect(onSelectSpace).not.toHaveBeenCalled();
  });

});
