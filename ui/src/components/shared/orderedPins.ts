export function normalizeOrderedPinIds(value: unknown, limit = 1000): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => (
    typeof entry === 'string' && Boolean(entry.trim())
  )))].slice(0, limit);
}

export function reconcileOrderedPinIds(
  orderedIds: readonly string[],
  pinnedIds: readonly string[],
): string[] {
  const seen = new Set(orderedIds);
  const next = [...orderedIds];
  for (const id of pinnedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  return next;
}
