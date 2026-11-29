export const CONVERSATION_SIDEBAR_SORT_FIELDS = ["started_at", "block_count"] as const;
export type ConversationSidebarSortField = (typeof CONVERSATION_SIDEBAR_SORT_FIELDS)[number];

/** The order of a sidebar group's rows: one field in a direction, ties broken by id. */
export type ConversationSidebarSort = `${ConversationSidebarSortField}:${"asc" | "desc"}`;

export const DEFAULT_CONVERSATION_SIDEBAR_SORT: ConversationSidebarSort = "started_at:desc";

export function parseConversationSidebarSort(value: unknown): ConversationSidebarSort | null {
  if (typeof value !== "string") return null;
  const match = /^(started_at|block_count):(asc|desc)$/.exec(value);
  return match ? value as ConversationSidebarSort : null;
}

export interface ConversationSidebarOrderRow {
  id: string;
  started_at: string;
  block_count: number;
}

export function conversationSidebarSortValue(row: ConversationSidebarOrderRow, sort: ConversationSidebarSort): string | number {
  return sort.startsWith("block_count:") ? row.block_count : row.started_at;
}

export function compareConversationSidebarRows(
  left: ConversationSidebarOrderRow,
  right: ConversationSidebarOrderRow,
  sort: ConversationSidebarSort,
): number {
  const leftValue = conversationSidebarSortValue(left, sort);
  const rightValue = conversationSidebarSortValue(right, sort);
  if (leftValue !== rightValue) {
    const ascending = typeof leftValue === "number"
      ? leftValue - (rightValue as number)
      : leftValue.localeCompare(rightValue as string);
    return sort.endsWith(":asc") ? ascending : -ascending;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}
