/**
 * Queries scoped to one branch of a windowed sidebar tree: a row and the rows below it at a deeper level. The tree is
 * one flat list of rows, so a node's descendants are its following rows rather than its DOM children.
 */
import { waitFor, within, type ByRoleOptions, type Matcher } from '@testing-library/react';

type Anchor = Element | (() => Element);

function rows(anchor: Anchor): HTMLElement[] {
  const element = typeof anchor === 'function' ? anchor() : anchor;
  const row = element.closest<HTMLElement>('[role="treeitem"]');
  if (!row) throw new Error('The element is not in a sidebar tree row');
  const all = [...row.closest('[role="tree"]')!.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  const level = Number(row.getAttribute('aria-level'));
  const start = all.indexOf(row);
  const end = all.findIndex((candidate, index) => index > start && Number(candidate.getAttribute('aria-level')) <= level);
  return all.slice(start, end < 0 ? undefined : end);
}

function single<T>(matches: T[], description: string): T {
  if (matches.length !== 1) throw new Error(`Expected one ${description} in the branch, found ${matches.length}`);
  return matches[0]!;
}

export function treeBranch(anchor: Anchor) {
  const allByRole = (role: string, options?: ByRoleOptions) => rows(anchor).flatMap((row) => within(row).queryAllByRole(role, options));
  const allByText = (text: Matcher) => rows(anchor).flatMap((row) => within(row).queryAllByText(text));
  const describe = (role: string, options?: ByRoleOptions) => `${role}${options?.name ? ` named ${String(options.name)}` : ''}`;
  const branch = {
    rows: () => rows(anchor),
    queryByRole: (role: string, options?: ByRoleOptions) => allByRole(role, options)[0] ?? null,
    getByRole: (role: string, options?: ByRoleOptions) => single(allByRole(role, options), describe(role, options)),
    getAllByRole: (role: string, options?: ByRoleOptions) => {
      const matches = allByRole(role, options);
      if (matches.length === 0) throw new Error(`Expected a ${describe(role, options)} in the branch`);
      return matches;
    },
    findByRole: (role: string, options?: ByRoleOptions) => waitFor(() => branch.getByRole(role, options)),
    getAllByText: (text: Matcher) => {
      const matches = allByText(text);
      if (matches.length === 0) throw new Error(`Expected text ${String(text)} in the branch`);
      return matches;
    },
  };
  return branch;
}
