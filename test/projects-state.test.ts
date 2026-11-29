import { describe, expect, it } from 'vitest';

import {
  moveTo,
  projectsRouteParams,
  readProjectsLocation,
  rememberLocation,
  type ProjectsLocation,
  type ProjectsMemory,
} from '../ui/src/views/projects/projects-state';

const EMPTY: ProjectsMemory = { last: null, branches: {}, bases: {} };
const REPOS = ['r1', 'r2'];

function roundTrip(location: ProjectsLocation): ProjectsLocation {
  const params = Object.fromEntries(Object.entries(projectsRouteParams(location)).filter((entry): entry is [string, string] => entry[1] !== null));
  return readProjectsLocation(params, EMPTY, REPOS);
}

describe('projects location', () => {
  it('reads back what it writes for an overview and for a branch with a commit and a base', () => {
    const overview: ProjectsLocation = { selection: { kind: 'overview', repo: 'r1' }, base: { rev: 'main', branch: 'main' } };
    const branch: ProjectsLocation = {
      selection: { kind: 'branch', repo: 'r2', branch: 'feature/x', focus: { kind: 'commit', rev: 'c0ffee' } },
      base: { rev: 'a'.repeat(40), branch: 'develop' },
    };
    const defaultCommit: ProjectsLocation = { selection: { kind: 'branch', repo: 'r2', branch: 'main', focus: null }, base: null };
    expect(roundTrip(overview)).toEqual(overview);
    expect(roundTrip(branch)).toEqual(branch);
    expect(roundTrip(defaultCommit)).toEqual(defaultCommit);
    const uncommitted: ProjectsLocation = { selection: { kind: 'branch', repo: 'r2', branch: 'feature/x', focus: { kind: 'uncommitted' } }, base: null };
    expect(roundTrip(uncommitted)).toEqual(uncommitted);
  });

  it('reads a legacy compare=a..b link as base a, pinned from its branch, and commit b', () => {
    expect(readProjectsLocation({ repo: 'r1', branch: 'feature/x', compare: 'old..new', mode: 'range' }, EMPTY, REPOS)).toEqual({
      selection: { kind: 'branch', repo: 'r1', branch: 'feature/x', focus: { kind: 'commit', rev: 'new' } },
      base: { rev: 'old', branch: 'feature/x' },
    });
  });

  it('keeps the base across branches of its project, and never shows it under another project', () => {
    let memory = EMPTY;
    const show = (location: ProjectsLocation) => {
      memory = rememberLocation(memory, location);
      return location;
    };
    const pinned = show({ selection: { kind: 'branch', repo: 'r1', branch: 'main', focus: null }, base: { rev: 'abc1234', branch: 'main' } });
    const sibling = show(moveTo(pinned, memory, { kind: 'branch', repo: 'r1', branch: 'feature/x', focus: null }));
    expect(sibling.base).toEqual({ rev: 'abc1234', branch: 'main' });
    const elsewhere = show(moveTo(sibling, memory, { kind: 'branch', repo: 'r2', branch: 'main', focus: null }));
    expect(elsewhere.base).toBeNull();
    const back = show(moveTo(elsewhere, memory, { kind: 'overview', repo: 'r1' }));
    expect(back.base).toEqual({ rev: 'abc1234', branch: 'main' });
    expect(readProjectsLocation({}, memory, REPOS)).toEqual(back);
  });
});
