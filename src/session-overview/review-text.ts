/** The text a version of an item is reviewed as: its title as a heading, then its body. */
export function overviewItemReviewText(item: { title: string; body: string }): string {
  return item.body === "" ? `# ${item.title}\n` : `# ${item.title}\n\n${item.body}`;
}
