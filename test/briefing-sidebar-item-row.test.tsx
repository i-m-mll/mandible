// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from './helpers/dom.js';
import { treeBranch } from './helpers/sidebar-tree';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as api from '../ui/src/api';
import {
  type BriefingBundle,
  type BriefingGroup,
} from '../ui/src/api';
import { CollectionsSidebar } from '../ui/src/views/feedback/CollectionsSidebar';
import { BriefingGroupDetail } from '../ui/src/views/feedback/BriefingGroupDetail';
import {
  feedbackCollectionIdentity,
  type FeedbackCollection,
} from '../ui/src/views/feedback/collection-model';
import {
  DEFAULT_BRIEFING_COLLECTION_VIEW_STATE,
  normalizeBriefingCollectionViewState,
  type BriefingCollectionViewState,
} from '../ui/src/views/feedback/collection-view-state';

const firstId = 'e4c52737-40e4-472a-8367-fbdbe97801a2';
const secondId = '06e4aec0-cf58-4a7f-86df-415e08a4eb8e';
const thirdId = '5d186de4-075e-4228-a070-e6c5be9dcbf8';
const roundId = '9fe126c4-74c5-4aa5-af9e-48e4f3a637c6';

const collections: FeedbackCollection[] = [
  { id: feedbackCollectionIdentity(firstId), collectionId: firstId, label: 'First briefing', unansweredDirectiveCount: 0, latestRoundId: 'round-1', createdAt: 1, updatedAt: 3, projectIds: [] },
  { id: feedbackCollectionIdentity(secondId), collectionId: secondId, label: 'Second briefing', unansweredDirectiveCount: 2, latestRoundId: 'round-2', createdAt: 1, updatedAt: 2, projectIds: [] },
  { id: feedbackCollectionIdentity(thirdId), collectionId: thirdId, label: 'Third briefing', unansweredDirectiveCount: 0, latestRoundId: 'round-3', createdAt: 1, updatedAt: 1, projectIds: [] },
];

function Harness({
  initialViewState,
  selectedCollectionId = null,
  onSelect = () => undefined,
  bundles = [],
  groups = [],
}: {
  initialViewState?: Partial<BriefingCollectionViewState>;
  selectedCollectionId?: string | null;
  onSelect?: (collection: FeedbackCollection) => void;
  bundles?: BriefingBundle[];
  groups?: BriefingGroup[];
} = {}): JSX.Element {
  const [viewState, setViewState] = useState<BriefingCollectionViewState>({
    ...DEFAULT_BRIEFING_COLLECTION_VIEW_STATE,
    ...initialViewState,
  });
  return (
    <>
      <CollectionsSidebar
      confirmedLoaded
        collections={collections}
        bundles={bundles}
        groups={groups}
        selectedCollectionId={selectedCollectionId}
        viewState={viewState}
        setViewState={setViewState}
        onSelect={onSelect}
      />
      <output data-testid="view-state">{JSON.stringify(viewState)}</output>
    </>
  );
}

const groupedUpdates: BriefingGroup = {
  id: '12345678-1234-4123-8123-123456789abc',
  key: 'release-review',
  name: 'Release review',
  createdAt: 1,
  updatedAt: 2,
  destinations: [],
  destinationHistory: [],
  current: {
    id: '00000000-1234-4123-8123-123456789abc',
    name: 'Accepted layout',
    createdAt: 1,
    updatedAt: 1,
    members: [{ position: 0, briefing: collections[0], source: null }],
    layout: [{ kind: 'briefing', briefing: collections[0], source: null }],
  },
  updates: [
    {
      id: '11111111-1234-4123-8123-123456789abc',
      name: 'First proposal',
      createdAt: 1,
      updatedAt: 1,
      members: [{ position: 0, briefing: collections[0], source: null }],
      layout: [{ kind: 'briefing', briefing: collections[0], source: null }],
    },
    {
      id: '22222222-1234-4123-8123-123456789abc',
      name: 'Second proposal',
      createdAt: 1,
      updatedAt: 2,
      members: [
        { position: 0, briefing: collections[1], source: null },
        { position: 1, briefing: collections[2], source: null },
      ],
      layout: [{ kind: 'subgroup', name: 'Research', members: [{ kind: 'briefing', briefing: collections[1], source: null }, { kind: 'briefing', briefing: collections[2], source: null }] }],
    },
  ],
};

function GroupHarness(): JSX.Element {
  const [viewState, setViewState] = useState<BriefingCollectionViewState>(DEFAULT_BRIEFING_COLLECTION_VIEW_STATE);
  const selectedUpdateId = groupedUpdates.updates.find((update) => update.id === viewState.selectedGroupUpdateIds[groupedUpdates.id])?.id
    ?? null;
  return (
    <>
      <CollectionsSidebar
      confirmedLoaded
        collections={collections}
        groups={[groupedUpdates]}
        selectedCollectionId={viewState.selectedCollectionId}
        selectedGroupId={viewState.selectedGroupId}
        viewState={viewState}
        setViewState={setViewState}
        onSelect={(collection) => setViewState((current) => ({ ...current, selectedCollectionId: collection.id, selectedGroupId: null }))}
        onSelectGroup={(group) => setViewState((current) => ({ ...current, selectedGroupId: group.id, selectedCollectionId: null }))}
      />
      {viewState.selectedGroupId === groupedUpdates.id ? (
        <BriefingGroupDetail
          group={groupedUpdates}
          selectedUpdateId={selectedUpdateId}
          onSelectUpdate={(updateId) => setViewState((current) => {
            const selectedGroupUpdateIds = { ...current.selectedGroupUpdateIds };
            if (updateId) selectedGroupUpdateIds[groupedUpdates.id] = updateId;
            else delete selectedGroupUpdateIds[groupedUpdates.id];
            return { ...current, selectedGroupUpdateIds };
          })}
        />
      ) : null}
      <output data-testid="view-state">{JSON.stringify(viewState)}</output>
    </>
  );
}

beforeEach(() => {
  vi.spyOn(api, 'listCanonicalProjects').mockResolvedValue([]);
  vi.spyOn(api, 'getSidebarOrderPreference').mockResolvedValue({
    version: 1, key: 'sidebar_order', value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} }, revision: 0,
  });
  vi.spyOn(api, 'updateSidebarOrderPreference').mockImplementation(async (value, revision) => ({
    version: 1, key: 'sidebar_order', value, revision: revision + 1,
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Briefing sidebar row actions', () => {
  it('folds a group from its heading and opens its overview only from its open action', async () => {
    render(<GroupHarness />);

    const groupHeading = screen.getByRole('button', { name: 'Release review' });
    const group = treeBranch(() => screen.getByRole('button', { name: 'Release review' }));
    const reorderHandle = await group.findByRole('button', { name: 'Reorder Release review' });
    const disclosure = group.getByRole('button', { name: 'Collapse Release review' });
    expect(reorderHandle.dataset.sidebarReorderHandle).toBe(`group:${groupedUpdates.id}`);
    expect(groupHeading.hasAttribute('data-sidebar-reorder-handle')).toBe(false);
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    expect(group.getByRole('button', { name: 'Select briefing First briefing' })).toBeTruthy();

    fireEvent.click(groupHeading);
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('heading', { name: 'Release review' })).toBeNull();

    fireEvent.click(group.getByRole('button', { name: 'Open Release review overview' }));
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('heading', { name: 'Release review' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open First briefing' })).toBeTruthy();

    const secondProposal = within(screen.getByRole('list', { name: 'Pending changes' }))
      .getByRole('button', { name: /Second proposal/ });
    fireEvent.click(secondProposal);
    expect(secondProposal.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(disclosure);
    expect(group.queryByRole('button', { name: 'Select briefing First briefing' })).toBeNull();
    expect(group.getAllByRole('button', { name: /Select briefing/ }).map((button) => button.getAttribute('aria-label')))
      .toEqual(['Select briefing Second briefing', 'Select briefing Third briefing']);
    expect(JSON.parse(screen.getByTestId('view-state').textContent ?? '{}').selectedGroupUpdateIds)
      .toEqual({ [groupedUpdates.id]: groupedUpdates.updates[1].id });

    fireEvent.click(secondProposal);
    expect(secondProposal.getAttribute('aria-pressed')).toBe('false');
    expect(group.getByRole('button', { name: 'Select briefing First briefing' })).toBeTruthy();
    expect(group.queryByRole('button', { name: /Research/ })).toBeNull();
    expect(JSON.parse(screen.getByTestId('view-state').textContent ?? '{}').selectedGroupUpdateIds).toEqual({});

    fireEvent.click(secondProposal);
    const subgroupToggle = group.getByRole('button', { name: 'Collapse Research' });
    fireEvent.click(subgroupToggle);
    expect(subgroupToggle.getAttribute('aria-expanded')).toBe('false');
    expect(group.queryByRole('button', { name: 'Select briefing Second briefing' })).toBeNull();

    fireEvent.click(disclosure);
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(JSON.parse(screen.getByTestId('view-state').textContent ?? '{}').selectedGroupId).toBe(groupedUpdates.id);

    fireEvent.click(disclosure);
    fireEvent.click(group.getByRole('button', { name: 'Expand Research' }));
    fireEvent.click(group.getByRole('button', { name: 'Select briefing Second briefing' }));
    expect(JSON.parse(screen.getByTestId('view-state').textContent ?? '{}')).toMatchObject({
      selectedCollectionId: collections[1].id,
      selectedGroupId: null,
    });
  });

  it('lets the operator dismiss a proposal that needs a protected merge', async () => {
    const selected = groupedUpdates.updates[0];
    const readyGroup: BriefingGroup = {
      ...groupedUpdates,
      reviewCandidates: [{
        proposalBundleId: selected.id,
        expectedBaseBundleId: groupedUpdates.current!.id,
        compositionRunId: 'composition-run-1',
        bindingDigest: 'b'.repeat(64),
        ready: true,
        blockerCode: null,
        blockerMessage: null,
        layoutChanged: false,
        destinationChanges: [],
        items: [{
          position: 0,
          layoutPosition: 0,
          subgroupPosition: -1,
          proposalBriefingId: firstId,
          proposalRoundId: roundId,
          proposalArtifactVersionId: 'artifact-version-2',
          proposalContentHash: 'b'.repeat(64),
          baseBriefingId: firstId,
          baseRoundId: 'base-round',
          baseArtifactVersionId: 'artifact-version-1',
          baseContentHash: 'a'.repeat(64),
          changed: true,
          submissionId: 'submission-1',
        }],
      }],
    };
    const onDisposition = vi.fn();
    const dismissal = vi.spyOn(api, 'dismissBriefingGroupProposal').mockResolvedValue({ ...readyGroup, updates: [] });
    const view = render(
      <BriefingGroupDetail group={readyGroup} selectedUpdateId={null} onSelectUpdate={() => undefined} onDisposition={onDisposition} />,
    );
    const candidateRow = () => screen.getByRole('button', { name: /First proposal/ }).closest('li')!;
    const action = (name: string) => within(candidateRow()).getByRole('button', { name }) as HTMLButtonElement;
    expect(action('Accept').disabled).toBe(false);

    view.rerender(
      <BriefingGroupDetail
        group={{
          ...readyGroup,
          reviewCandidates: [{
            ...readyGroup.reviewCandidates![0],
            ready: false,
            bindingDigest: null,
            blockerCode: 'briefing_review_repository_authority_required',
            blockerMessage: 'Protected merge promotion is required.',
          }],
        }}
        selectedUpdateId={selected.id}
        onSelectUpdate={() => undefined}
        onDisposition={onDisposition}
      />,
    );
    expect(action('Accept').disabled).toBe(true);
    expect(action('Dismiss').disabled).toBe(false);
    fireEvent.click(action('Dismiss'));
    expect(dismissal).toHaveBeenCalledWith(expect.objectContaining({ id: readyGroup.id }), selected.id);
    await Promise.resolve();
    expect(onDisposition).toHaveBeenCalledWith(expect.objectContaining({ updates: [] }));
  });

  it('fails closed across adjacent groups while stale proposal ownership reconciles', () => {
    const saraGroup: BriefingGroup = {
      id: 'aaaaaaaa-1234-4123-8123-123456789abc',
      key: 'saras-skill-breakdown',
      name: "Sara's skill, breakdown",
      createdAt: 1,
      updatedAt: 2,
      current: {
        id: 'bbbbbbbb-1234-4123-8123-123456789abc',
        name: 'Sara current layout',
        createdAt: 1,
        updatedAt: 1,
        members: [{ position: 0, briefing: collections[2], source: null }],
        layout: [{ kind: 'briefing', briefing: collections[2], source: null }],
      },
      updates: [],
      destinations: [],
      destinationHistory: [],
    };
    const selectedGroupUpdateIds = {
      [groupedUpdates.id]: groupedUpdates.updates[1].id,
      [saraGroup.id]: groupedUpdates.updates[1].id,
    };
    const staleSaraGroup = { ...saraGroup, updates: [groupedUpdates.updates[1]] };
    const view = render(
      <Harness
        groups={[staleSaraGroup, groupedUpdates]}
        initialViewState={{ selectedGroupUpdateIds }}
      />,
    );

    const agentPolicy = () => treeBranch(screen.getByRole('button', { name: 'Release review' }));
    const sara = () => treeBranch(screen.getByRole('button', { name: "Sara's skill, breakdown" }));

    expect(agentPolicy().queryByRole('button', { name: /Research/ })).toBeNull();
    expect(agentPolicy().getByRole('button', { name: 'Select briefing First briefing' })).toBeTruthy();
    expect(sara().queryByRole('button', { name: /Research/ })).toBeNull();
    expect(sara().getByRole('button', { name: 'Select briefing Third briefing' })).toBeTruthy();

    view.rerender(
      <Harness
        groups={[groupedUpdates, saraGroup]}
        initialViewState={{ selectedGroupUpdateIds }}
      />,
    );

    expect(agentPolicy().getByRole('button', { name: 'Collapse Research' })).toBeTruthy();
    expect(agentPolicy().getAllByRole('button', { name: /Select briefing/ })
      .map((button) => button.getAttribute('aria-label'))).toEqual([
      'Select briefing Second briefing',
      'Select briefing Third briefing',
    ]);
    expect(sara().queryByRole('button', { name: /Research/ })).toBeNull();
    expect(sara().getAllByRole('button', { name: /Select briefing/ })
      .map((button) => button.getAttribute('aria-label'))).toEqual(['Select briefing Third briefing']);
  });

  it('archives and restores a Briefing and a group from their menus, showing archived ones only under Archived', async () => {
    let applyLifecycle: (target: { kind: 'briefing' | 'group'; id: string }, archived: boolean) => void = () => undefined;
    const lifecycle = vi.spyOn(api, 'setBriefingLifecycle').mockImplementation(async (target, archived) => applyLifecycle(target, archived));
    function LifecycleHarness(): JSX.Element {
      const [rows, setRows] = useState<FeedbackCollection[]>(collections.map((entry) => ({ ...entry, archivedAt: null })));
      const [group, setGroup] = useState<BriefingGroup>({ ...groupedUpdates, updates: [], archivedAt: null });
      const [viewState, setViewState] = useState<BriefingCollectionViewState>(DEFAULT_BRIEFING_COLLECTION_VIEW_STATE);
      applyLifecycle = (target, archived) => {
        const archivedAt = archived ? 5 : null;
        if (target.kind === 'group') setGroup((current) => ({ ...current, archivedAt }));
        else setRows((current) => current.map((entry) => entry.collectionId === target.id ? { ...entry, archivedAt } : entry));
      };
      return (
        <CollectionsSidebar
          confirmedLoaded
          collections={rows}
          groups={[group]}
          selectedCollectionId={null}
          viewState={viewState}
          setViewState={setViewState}
          onSelect={() => undefined}
        />
      );
    }
    render(<LifecycleHarness />);
    const shown = () => screen.queryAllByRole('button', { name: /^(Select briefing .*|Release review)$/ })
      .map((button) => button.getAttribute('aria-label') ?? button.textContent);
    const choose = async (menu: string, item: string) => {
      fireEvent.click(screen.getByRole('button', { name: menu }));
      fireEvent.click(await screen.findByRole('menuitem', { name: item }));
    };
    const search = (query: string) => fireEvent.input(screen.getByRole('combobox', { name: 'Search briefings' }), { target: { value: query } });
    await screen.findByRole('button', { name: 'Release review' });
    expect(shown()).toEqual([
      'Release review', 'Select briefing First briefing', 'Select briefing Second briefing', 'Select briefing Third briefing',
    ]);

    await choose('Briefing actions for Second briefing', 'Archive Second briefing');
    await choose('Briefing group actions for Release review', 'Archive Release review');
    await waitFor(() => expect(shown()).toEqual(['Select briefing Third briefing']));

    search('lifecycle:archived');
    await waitFor(() => expect(shown()).toEqual([
      'Release review', 'Select briefing First briefing', 'Select briefing Second briefing',
    ]));

    await choose('Briefing actions for Second briefing', 'Restore Second briefing');
    await choose('Briefing group actions for Release review', 'Restore Release review');
    await waitFor(() => expect(shown()).toEqual([]));
    expect(lifecycle.mock.calls).toEqual([
      [{ kind: 'briefing', id: secondId }, true],
      [{ kind: 'group', id: groupedUpdates.id }, true],
      [{ kind: 'briefing', id: secondId }, false],
      [{ kind: 'group', id: groupedUpdates.id }, false],
    ]);

    search('');
    await waitFor(() => expect(shown()).toEqual([
      'Release review', 'Select briefing First briefing', 'Select briefing Second briefing', 'Select briefing Third briefing',
    ]));
  });

  it('normalizes persisted Briefing filters, carrying an older search and lifecycle into the query', () => {
    expect(normalizeBriefingCollectionViewState({
      pinnedOnly: true,
      pinnedCollectionIds: [collections[0].id],
    })).toMatchObject({ pinnedOnly: true, pinnedCollectionIds: [collections[0].id], query: '' });
    expect(normalizeBriefingCollectionViewState({
      pinnedOnly: 'yes',
      collectionSourceFilter: 'plan',
      collectionLifecycle: 'archived',
    })).toMatchObject({ pinnedOnly: false, query: 'plan lifecycle:archived' });
    expect(normalizeBriefingCollectionViewState({
      selectedGroupId: 'group-1',
      selectedCollectionId: 'briefing:old-selection',
      selectedGroupUpdateIds: { 'group-1': 'update-2', ignored: 4 },
    })).toMatchObject({
      selectedGroupId: 'group-1',
      selectedCollectionId: null,
      selectedGroupUpdateIds: { 'group-1': 'update-2' },
    });
  });

  
});
