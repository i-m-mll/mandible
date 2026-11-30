import type { ReactNode } from 'react';

import type { SidebarArrangedSection, SidebarGroupSection, SidebarItemSection } from './sidebar-arrangement';

/** An item row's height before the sidebar's text size is known. */
export const SIDEBAR_TREE_DEFAULT_ROW_PX = 32;
/** How much taller a leading row is than an item row. */
const SIDEBAR_TREE_LEADING_EXTRA_PX = 4;
/** The space above a group node that follows another, and above the first section after a leading row. */
export const SIDEBAR_TREE_SECTION_GAP_PX = 8;
/** The space above a top-level section that follows another: twice that between groups. */
export const SIDEBAR_TREE_CATEGORY_GAP_PX = 2 * SIDEBAR_TREE_SECTION_GAP_PX;

/** A section with a header row: a top-level section, or a group node under the grouping header. */
export type SidebarHeaderSection<T> = SidebarArrangedSection<T> | SidebarGroupSection<T>;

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

/** A section the server pages: `total` rows exist, and `onShowMore` loads the next page. */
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
  /** The row's height, including its `gap`. */
  size: number;
  /** The space above the row's content that separates it from the section before. */
  gap: number;
  /** The fold key that folds this row's children, for a row that has them. */
  foldKey?: string;
  expanded?: boolean;
};

export type SidebarTreeRow<T> = Place & (
  | { kind: 'leading' }
  /** Stands where the first row would be when there are no sections. */
  | { kind: 'empty' }
  | { kind: 'section'; section: SidebarHeaderSection<T> }
  | { kind: 'item'; section: SidebarItemSection<T>; item: T; id: string }
  | { kind: 'node'; node: SidebarTreeNode }
  | {
    kind: 'more';
    section: SidebarItemSection<T>;
    /** The section's new shown count, or null when Show more only loads rows already counted as shown. */
    next: number | null;
    /** Whether Show more must load the next page. */
    fetch: boolean;
    loading: boolean;
    /** The key of the first row Show more reveals, when it is already loaded. */
    firstNewKey: string | null;
    paging?: SidebarSectionPaging;
  }
);

type Unplaced<R> = R extends unknown ? Omit<R, 'start' | 'gap'> : never;

export type SidebarTreeInput<T> = {
  sections: readonly SidebarArrangedSection<T>[];
  getId(row: T): string;
  expanded(foldKey: string): boolean;
  /** Whether a leading row, such as a New action, comes first. */
  leading: boolean;
  /**
   * An item row's height: the list row rhythm at the sidebar's text size. Section, Show more and empty rows share it.
   * No row is measured: the windowed tree positions rows from this alone.
   */
  rowPx: number;
  nested?(row: T): SidebarTreeNesting | undefined;
  paging?(section: SidebarItemSection<T>): SidebarSectionPaging | undefined;
  /** The cap on capped sections: `limit` rows by default and per Show more, and how many a section shows now. */
  cap?: { limit: number; shown(sectionKey: string): number };
};

/**
 * Whether a section shows a bounded number of rows: a grouping derived by a rule, or any section its source pages.
 * Pinned and categories are curated, and the ungrouped rows come last, so they show in full.
 */
export const capsSection = (section: SidebarItemSection<unknown>, paged: boolean) => paged || section.kind === 'group';

/** Whether a section has a header row: all do except the rest of an ungrouped view with nothing before it. */
const headed = (section: SidebarArrangedSection<unknown>) => section.kind !== 'rest' || section.heading !== null;

/**
 * The visible rows of an arranged sidebar, in order: the leading row, then each section's header and, while it is
 * expanded, its items and their expanded nested rows; under the grouping header, each group node's header and its
 * items, whose titles step in by the icon column. A capped section shows its first `cap.shown` items and a Show
 * more row, unless that would hide a single item. Every row carries its tree position and its offset.
 */
export function flattenSidebarTree<T>(input: SidebarTreeInput<T>): SidebarTreeRow<T>[] {
  const rows: SidebarTreeRow<T>[] = [];
  let offset = 0;
  let gap = 0;
  const push = (row: Unplaced<SidebarTreeRow<T>>) => {
    rows.push({ ...row, start: offset, gap, size: row.size + gap } as SidebarTreeRow<T>);
    offset += row.size + gap;
    gap = 0;
  };
  const pushNodes = (nodes: readonly SidebarTreeNode[], level: number, parentKey: string, indent: number) => {
    nodes.forEach((node, index) => {
      const key = `${parentKey}/${node.key}`;
      const foldKey = node.children?.foldKey;
      const expanded = foldKey === undefined ? undefined : input.expanded(foldKey);
      push({
        kind: 'node', node, key, level, posInSet: index + 1, setSize: nodes.length, parentKey, indent,
        size: input.rowPx, foldKey, expanded,
      });
      if (expanded) pushNodes(node.children!.nodes, level + 1, key, indent + 1);
    });
  };
  const pushItems = (section: SidebarItemSection<T>, level: number, parentKey: string | null, indent: number) => {
    const paging = input.paging?.(section);
    const loaded = section.rows.length;
    const setSize = paging?.total ?? loaded;
    const capped = capsSection(section, paging !== undefined);
    const target = capped && input.cap ? input.cap.shown(section.key) : Number.POSITIVE_INFINITY;
    const cut = setSize - target >= 2 ? target : setSize;
    const shown = Math.min(cut, loaded);
    section.rows.slice(0, shown).forEach((item, index) => {
      const id = input.getId(item);
      const key = `${section.key}/${id}`;
      const nesting = input.nested?.(item);
      const expanded = nesting ? input.expanded(nesting.foldKey) : undefined;
      push({
        kind: 'item', section, item, id, key, level, posInSet: index + 1, setSize, parentKey, indent,
        size: input.rowPx, foldKey: nesting?.foldKey, expanded,
      });
      if (expanded) pushNodes(nesting!.nodes, level + 1, key, indent + 1);
    });
    if (shown < setSize) {
      const next = shown < cut || !input.cap || !capped ? null : cut + input.cap.limit;
      const firstNew = section.rows[shown];
      push({
        kind: 'more', section, paging, key: `${section.key}/more`, level, posInSet: 0, setSize, parentKey, indent,
        size: input.rowPx,
        next,
        fetch: paging !== undefined && (next === null || next > loaded),
        loading: paging?.loading ?? false,
        firstNewKey: firstNew === undefined ? null : `${section.key}/${input.getId(firstNew)}`,
      });
    }
  };

  if (input.leading) {
    push({ kind: 'leading', key: 'leading', level: 1, posInSet: 0, setSize: 0, parentKey: null, indent: 0, size: input.rowPx + SIDEBAR_TREE_LEADING_EXTRA_PX });
  }
  const pushHeader = (section: SidebarHeaderSection<T>, level: number, posInSet: number, setSize: number, parentKey: string | null) => {
    const expanded = input.expanded(section.key);
    push({
      kind: 'section', section, key: section.key, level, posInSet, setSize, parentKey,
      indent: 0, size: input.rowPx, foldKey: section.key, expanded,
    });
    return expanded;
  };
  const topLevel = input.sections.reduce((count, section) => count + (section.kind === 'rest' && section.heading === null ? section.rows.length : 1), 0);
  let position = 0;
  for (const section of input.sections) {
    if (rows.length > 0) gap = Math.max(gap, position === 0 ? SIDEBAR_TREE_SECTION_GAP_PX : SIDEBAR_TREE_CATEGORY_GAP_PX);
    if (section.kind === 'rest' && section.heading === null) {
      const start = rows.length;
      pushItems(section, 1, null, 0);
      for (const row of rows.slice(start)) {
        if (row.level === 1 && row.kind === 'item') Object.assign(row, { posInSet: ++position, setSize: topLevel });
      }
      continue;
    }
    if (!pushHeader(section, 1, ++position, topLevel, null)) continue;
    if (section.kind !== 'grouping') {
      pushItems(section, 2, section.key, 0);
      continue;
    }
    section.groups.forEach((group, index) => {
      if (index > 0) gap = SIDEBAR_TREE_SECTION_GAP_PX;
      if (pushHeader(group, 2, index + 1, section.groups.length, section.key)) pushItems(group, 3, group.key, 1);
    });
  }
  if (input.sections.length === 0) {
    push({ kind: 'empty', key: 'empty', level: 1, posInSet: 0, setSize: 0, parentKey: null, indent: 0, size: input.rowPx });
  }
  return rows;
}

export type SidebarTreePath = {
  key: string;
  foldKeys: string[];
  /** For a row in a capped section, the section and how many of its rows must show for it to show. */
  disclose: { sectionKey: string; count: number } | null;
};

/**
 * Where the entity `id` sits in the arrangement, folded or capped or not: the key of its first row, the fold keys
 * that must be expanded, and the disclosure needed, for it to show.
 */
export function sidebarTreePath<T>(
  input: Pick<SidebarTreeInput<T>, 'sections' | 'getId' | 'nested' | 'paging'>,
  id: string,
): SidebarTreePath | null {
  const inNodes = (nodes: readonly SidebarTreeNode[], parentKey: string, foldKeys: string[]): Omit<SidebarTreePath, 'disclose'> | null => {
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
  const places = input.sections.flatMap((section) => (section.kind === 'grouping'
    ? section.groups.map((group) => ({ section: group as SidebarItemSection<T>, folds: [section.key, group.key] }))
    : [{ section, folds: headed(section) ? [section.key] : [] }]));
  for (const { section, folds: sectionFolds } of places) {
    const capped = capsSection(section, input.paging?.(section) !== undefined);
    for (const [index, item] of section.rows.entries()) {
      const disclose = capped ? { sectionKey: section.key, count: index + 1 } : null;
      const itemId = input.getId(item);
      const key = `${section.key}/${itemId}`;
      if (itemId === id) return { key, foldKeys: sectionFolds, disclose };
      const nesting = input.nested?.(item);
      if (nesting) {
        const found = inNodes(nesting.nodes, key, [...sectionFolds, nesting.foldKey]);
        if (found) return { ...found, disclose };
      }
    }
  }
  return null;
}
