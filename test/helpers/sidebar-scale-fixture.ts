/**
 * Synthetic Issues data at ledger scale for sidebar tests and benchmarks: `count` issues over 24 projects, sized and
 * mixed as the live ledger was on 2026-11-28 (6,727 issues), with pins, categories and one row listed under two
 * projects. Deterministic for a given `count` and `seed`; needs no ledger.
 */
import type { SidebarOrderPreferenceValue } from '../../ui/src/api';
import type { IssueRepoSummary, IssueSummary } from '../../ui/src/views/issues';

/** Issues and open issues per project, largest first, as measured. */
const PROJECT_SIZES: ReadonlyArray<readonly [total: number, open: number]> = [
  [2136, 334], [2123, 713], [861, 334], [659, 252], [446, 120], [204, 93], [97, 56], [93, 27],
  [32, 14], [12, 8], [11, 3], [9, 3], [9, 1], [7, 2], [7, 7], [6, 2],
  [3, 1], [3, 1], [2, 0], [2, 0], [2, 0], [1, 0], [1, 0], [1, 1],
];

const KINDS = [['feature', 2900], ['bug', 1966], ['unknown', 927], ['umbrella', 488], ['maintenance', 332], ['experiment', 77], ['tracker', 37]] as const;
const PRIORITIES = [['normal', 5609], ['high', 880], ['low', 226], ['urgent', 12]] as const;
const RESOLUTIONS = [['delivered', 4588], ['wontfix', 101], ['duplicate', 66]] as const;

const WORDS = [
  'sidebar', 'daemon', 'briefing', 'artifact', 'worktree', 'approval', 'timeline', 'ledger', 'session', 'parser',
  'render', 'refetch', 'selection', 'category', 'migration', 'preview', 'runtime', 'handoff', 'provider', 'stream',
  'keeps', 'loses', 'drops', 'shows', 'hangs', 'restores', 'reorders', 'folds', 'reloads', 'resets',
  'the', 'its', 'every', 'when', 'after', 'without', 'across', 'under', 'on', 'with',
];

const PIN_COUNT = 12;
const CATEGORY_SIZES = [5, 10, 25] as const;

export type SidebarScaleFixture = {
  repos: IssueRepoSummary[];
  sidebarOrder: SidebarOrderPreferenceValue;
  /** Item ids (`repo_id:issue id`) that also list under further projects. */
  extraProjects: ReadonlyMap<string, readonly string[]>;
};

function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function weighted<T extends string>(random: () => number, table: ReadonlyArray<readonly [T, number]>): T {
  const total = table.reduce((sum, [, weight]) => sum + weight, 0);
  let pick = random() * total;
  for (const [value, weight] of table) {
    pick -= weight;
    if (pick < 0) return value;
  }
  return table[table.length - 1]![0];
}

/** Largest-remainder apportionment of `count` over `weights`. */
function apportion(count: number, weights: readonly number[]): number[] {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const exact = weights.map((weight) => (weight * count) / total);
  const counts = exact.map(Math.floor);
  const order = exact.map((value, index) => [value - Math.floor(value), index] as const).sort((a, b) => b[0] - a[0]);
  const remainder = count - counts.reduce((sum, value) => sum + value, 0);
  for (let k = 0; k < remainder; k += 1) counts[order[k]![1]]! += 1;
  return counts;
}

function title(random: () => number): string {
  const words: string[] = [];
  let length = 0;
  const target = 30 + Math.floor(random() * 70);
  while (length < target) {
    const word = WORDS[Math.floor(random() * WORDS.length)]!;
    const rendered = random() < 0.06 ? `\`${word}\`` : word;
    words.push(rendered);
    length += rendered.length + 1;
  }
  words[0] = words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1);
  return words.join(' ');
}

export function sidebarScaleFixture(count: number, seed = 910744): SidebarScaleFixture {
  const random = prng(seed);
  const sizes = apportion(count, PROJECT_SIZES.map(([total]) => total));
  const start = Date.parse('2025-11-28T00:00:00Z');
  const span = 365 * 24 * 3600 * 1000;
  let serial = 0;

  const repos = PROJECT_SIZES.map(([total, open], projectIndex): IssueRepoSummary => {
    const repoId = `project-${String(projectIndex + 1).padStart(2, '0')}`;
    const issues = Array.from({ length: sizes[projectIndex]! }, (): IssueSummary => {
      serial += 1;
      const isOpen = random() < open / total;
      return {
        id: (serial * 2654435761 >>> 0).toString(16).padStart(8, '0').slice(0, 7),
        repo_id: repoId,
        repo_name: repoId,
        title: title(random),
        status: isOpen ? 'open' : 'closed',
        resolution: isOpen ? null : weighted(random, RESOLUTIONS),
        kind: weighted(random, KINDS),
        priority: weighted(random, PRIORITIES),
        labels: random() < 0.1 ? ['ui'] : [],
        author: 'fixture',
        created_at: new Date(start + Math.floor(random() * span)).toISOString(),
      };
    });
    return {
      repo_id: repoId,
      project_key: repoId,
      project_id: `prj_${repoId}`,
      repo_name: repoId,
      open_count: issues.filter((issue) => issue.status === 'open').length,
      delivered_count: issues.filter((issue) => issue.resolution === 'delivered').length,
      closed_count: issues.filter((issue) => issue.status === 'closed').length,
      issues,
    };
  });

  const itemIds = repos.flatMap((repo) => repo.issues.map((issue) => `${repo.repo_id}:${issue.id}`));
  const placed = PIN_COUNT + CATEGORY_SIZES.reduce((sum, size) => sum + size, 0) + 1;
  const chosen = new Set<string>();
  while (chosen.size < Math.min(placed, itemIds.length)) chosen.add(itemIds[Math.floor(random() * itemIds.length)]!);
  const pins = [...chosen].slice(0, PIN_COUNT);
  let offset = PIN_COUNT;
  const categories = CATEGORY_SIZES.map((size, index) => {
    const ids = [...chosen].slice(offset, offset + size);
    offset += size;
    return { id: `category-${index + 1}`, label: `Category ${index + 1}`, itemIds: ids };
  });
  const multiProject = [...chosen][offset];
  const projectOrder = repos.map((repo) => repo.project_id!).sort((a, b) => a.localeCompare(b)).reverse();

  return {
    repos,
    sidebarOrder: { pins: { issues: pins }, briefingTopLevelIds: null, projectOrder, categories: { issues: categories } },
    extraProjects: new Map(multiProject ? [[multiProject, [repos[multiProject.startsWith(`${repos[0]!.repo_id}:`) ? 1 : 0]!.project_id!]]] : []),
  };
}
