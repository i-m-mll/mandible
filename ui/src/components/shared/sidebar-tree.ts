import type { ReactNode } from 'react';

import type { SidebarItemSection } from './sidebar-arrangement';

/** Each row's height by kind. No row is measured: the windowed tree positions rows from these alone. */
export const SIDEBAR_TREE_ROW_PX = { leading: 36, section: 32, item: 32, more: 32 } as const;
/** The space above a top-level section header that follows another row. */
export const SIDEBAR_TREE_SECTION_GAP_PX = 8;

/** A row nested under an arranged item, such as a Briefing in a group. */
export type SidebarTreeNode = {
  /** Unique among its siblings; its row's key is its parent row's key, a slash, and this. */
  key: string;
  /** The entity the node stands for, so selecting it reveals the node. */
  id?: string;
  /** The node's own children, shown while `foldKey` is expanded. */
  children?: { foldKey: string; nodes: readonly SidebarTreeNode[] };
  render(): ReactNode;
  /** What keyboard navigation onto the node selects. */
  select?(): void;
};

/** An arranged item's nested rows, shown while `foldKey` is expanded. */
export type SidebarTreeNesting = { foldKey: string; nodes: readonly SidebarTreeNode[] };

/** A section the server pages: `total` rows exist, and "show more" loads the next page. */
export type SidebarSectionPaging = { total: number; loading: boolean; onShowMore(): void };

type Place = {
  key: string;
  /** 1 for top-level rows. */
  level: number;
  /** Position among the siblings at this level, from 1; 0 for a row that is not a tree item. */
  posInSet: number;
  setSize: number;
  parentKey: string | null;
  /** Steps of the icon column the row's title is inset by. */
  indent: number;
  start: number;
  size: number;
  /** The fold key that folds this row's children, for a row that has them. */
  foldKey?: string;
  expanded?: boolean;
};

export type SidebarTreeRow<T> = Place & (
  | { kind: 'leading' }
  | { kind: 'section'; section: SidebarItemSection<T> }
  | { kind: 'item'; section: SidebarItemSection<T>; item: T; id: string }
  | { kind: 'node'; node: SidebarTreeNode }
  | { kind: 'more'; section: SidebarItemSection<T>; paging: SidebarSectionPaging }
);

type WithoutStart<R> = R extends unknown ? Omit<R, 'start'> : never;

export type SidebarTreeInput<T> = {
  sections: readonly SidebarItemSection<T>[];
  getId(row: T): string;
  expanded(foldKey: string): boolean;
  /** Whether a leading row, such as a New action, comes first. */
  leading: boolean;
  nested?(row: T): SidebarTreeNesting | undefined;
  paging?(section: SidebarItemSection<T>): SidebarSectionPaging | undefined;
};

/** Whether a section's child titles step in by the icon column, as a project folder's do. */
const indentsChildren = (section: SidebarItemSection<unknown>) => section.kind === 'group' && section.projectId !== null;

/**
 * The visible rows of an arranged sidebar, in order: the leading row, then each section's header and, while it is
 * expanded, its items and their expanded nested rows. Every row carries its tree position and its offset.
 */
export function flattenSidebarTree<T>(input: SidebarTreeInput<T>): SidebarTreeRow<T>[] {
  const rows: SidebarTreeRow<T>[] = [];
  let offset = 0;
  const push = (row: WithoutStart<SidebarTreeRow<T>>) => {
    rows.push({ ...row, start: offset } as SidebarTreeRow<T>);
    offset += row.size;
  };
  const pushNodes = (nodes: readonly SidebarTreeNode[], level: number, parentKey: string, indent: number) => {
    nodes.forEach((node, index) => {
      const key = `${parentKey}/${node.key}`;
      const foldKey = node.children?.foldKey;
      const expanded = foldKey === undefined ? undefined : input.expanded(foldKey);
      push({
        kind: 'node', node, key, level, posInSet: index + 1, setSize: nodes.length, parentKey, indent,
        size: SIDEBAR_TREE_ROW_PX.item, foldKey, expanded,
      });
      if (expanded) pushNodes(node.children!.nodes, level + 1, key, indent + 1);
    });
  };
  const pushItems = (section: SidebarItemSection<T>, level: number, parentKey: string | null, indent: number) => {
    const paging = input.paging?.(section);
    const setSize = paging?.total ?? section.rows.length;
    section.rows.forEach((item, index) => {
      const id = input.getId(item);
      const key = `${section.key}/${id}`;
      const nesting = input.nested?.(item);
      const expanded = nesting ? input.expanded(nesting.foldKey) : undefined;
      push({
        kind: 'item', section, item, id, key, level, posInSet: index + 1, setSize, parentKey, indent,
        size: SIDEBAR_TREE_ROW_PX.item, foldKey: nesting?.foldKey, expanded,
      });
      if (expanded) pushNodes(nesting!.nodes, level + 1, key, indent + 1);
    });
    if (paging && section.rows.length < paging.total) {
      push({
        kind: 'more', section, paging, key: `${section.key}/more`, level, posInSet: 0, setSize, parentKey, indent,
        size: SIDEBAR_TREE_ROW_PX.more,
      });
    }
  };

  if (input.leading) {
    push({ kind: 'leading', key: 'leading', level: 1, posInSet: 0, setSize: 0, parentKey: null, indent: 0, size: SIDEBAR_TREE_ROW_PX.leading });
  }
  const topLevel = input.sections.reduce((count, section) => count + (section.kind === 'rest' ? section.rows.length : 1), 0);
  let position = 0;
  for (const section of input.sections) {
    if (section.kind === 'rest') {
      const start = rows.length;
      pushItems(section, 1, null, 0);
      for (const row of rows.slice(start)) {
        if (row.level === 1 && row.kind === 'item') Object.assign(row, { posInSet: ++position, setSize: topLevel });
      }
      continue;
    }
    const expanded = input.expanded(section.key);
    const gap = rows.length > 0 ? SIDEBAR_TREE_SECTION_GAP_PX : 0;
    push({
      kind: 'section', section, key: section.key, level: 1, posInSet: ++position, setSize: topLevel, parentKey: null,
      indent: 0, size: SIDEBAR_TREE_ROW_PX.section + gap, foldKey: section.key, expanded,
    });
    if (expanded) pushItems(section, 2, section.key, indentsChildren(section) ? 1 : 0);
  }
  return rows;
}

/**
 * Where the entity `id` sits in the arrangement, folded or not: the key of its first row, and the fold keys that must
 * be expanded for it to show.
 */
export function sidebarTreePath<T>(
  input: Pick<SidebarTreeInput<T>, 'sections' | 'getId' | 'nested'>,
  id: string,
): { key: string; foldKeys: string[] } | null {
  const inNodes = (nodes: readonly SidebarTreeNode[], parentKey: string, foldKeys: string[]): { key: string; foldKeys: string[] } | null => {
    for (const node of nodes) {
      const key = `${parentKey}/${node.key}`;
      if (node.id === id) return { key, foldKeys };
      if (node.children) {
        const found = inNodes(node.children.nodes, key, [...foldKeys, node.children.foldKey]);
        if (found) return found;
      }
    }
    return null;
  };
  for (const section of input.sections) {
    const sectionFolds = section.kind === 'rest' ? [] : [section.key];
    for (const item of section.rows) {
      const itemId = input.getId(item);
      const key = `${section.key}/${itemId}`;
      if (itemId === id) return { key, foldKeys: sectionFolds };
      const nesting = input.nested?.(item);
      if (nesting) {
        const found = inNodes(nesting.nodes, key, [...sectionFolds, nesting.foldKey]);
        if (found) return found;
      }
    }
  }
  return null;
}
