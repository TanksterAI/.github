/** A page's title. A blank name is a mistake in the page, so it throws instead of publishing an empty title. */
export function pageTitle(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '') {
    throw new Error('a page needs a title');
  }
  return trimmed;
}
