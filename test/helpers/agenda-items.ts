import type { AgendaListedItem } from '../../src/contracts';

/** An open item of a session's agenda, as the agenda listing gives it, with `overrides` laid over it. */
export function listedAgendaItem(overrides: Partial<AgendaListedItem> & Pick<AgendaListedItem, 'id'>): AgendaListedItem {
  const { id } = overrides;
  return {
    short_id: id.slice(0, 8),
    agenda_id: 'agenda-1',
    ordinal: 1,
    kind: 'note',
    title: `Item ${id}`,
    body: '',
    directives: [],
    author: { kind: 'agent', agent_ref: 'claude:agent-1' },
    created_at: 1_000,
    updated_at: 1_000,
    pinned_at: null,
    state: { status: 'open' },
    round_id: `round-${id}`,
    latest_submission: null,
    position: 'notes',
    review: { binding_id: `binding-${id}`, annotations: [], answers: [], pending: [], earlier: [] },
    agenda: { id: 'agenda-1', name: null, signed: false },
    holder: {
      session: { provider: 'claude', provider_session_id: 'abc12345-0000-0000-0000-000000000000' },
      agent_ref: 'claude:agent-1',
      gone: false,
    },
    project: null,
    ...overrides,
  } as AgendaListedItem;
}
