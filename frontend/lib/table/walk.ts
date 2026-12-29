// PORT: copied from CSW frontend/src/lib/table/walk.ts @ 0663c96 (sha256 1bbfb769e21fb1eb47a93433b63f50c3ab0b69bbbcc65732c28e2a8e268edc25).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
/**
 * Reading a whole server list page by page, and proving that what was read is the complete list (design contract
 * §8.1.10, decision 4 of the implementation plan). Nothing is ever computed over a list whose completeness is not
 * proven: a walk that cannot prove it fails, it never returns a partial list.
 *
 * Proof: from the first page through every `next_cursor`; `total` known and identical on every page; ids unique;
 * the number of items equals `total`; the last page has `next_cursor` null; no cursor empty or repeated.
 */

export interface PageLike<T> {
  readonly items: readonly T[];
  readonly total: number | null;
  readonly next_cursor: string | null;
}

/**
 * Why a walk could not prove a complete list: longer than it may read (`too_long`), changed while it was read
 * (`changed`), or longer than one page without a reported total (`no_total`: the API does not say its size).
 */
export class IncompleteListError extends Error {
  constructor(readonly reason: "too_long" | "changed" | "no_total") {
    super(reason);
    this.name = "IncompleteListError";
  }
}

/** The most pages a walk reads (contract §8.4.2b: 50 pages; its row bound is this × the rows per request). */
export const MAX_WALK_PAGES = 50;

export interface CompleteList<T, P extends PageLike<T> = PageLike<T>> {
  readonly items: readonly T[];
  readonly total: number;
  readonly pages: number;
  /** The first page as read (its metadata: the server's clock, a computed marker). */
  readonly first: P;
}

export async function walkComplete<T, P extends PageLike<T>>(
  fetchPage: (cursor: string | null) => Promise<P>,
  idOf: (item: T) => string,
  maxPages = MAX_WALK_PAGES,
): Promise<CompleteList<T, P>> {
  const items: T[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let total: number | null = null;
  let first: P | null = null;
  for (let pages = 1; ; pages += 1) {
    if (pages > maxPages) throw new IncompleteListError("too_long");
    const page: P = await fetchPage(cursor);
    first ??= page;
    if (page.total === null) throw new IncompleteListError("no_total");
    if (total !== null && page.total !== total) throw new IncompleteListError("changed");
    total = page.total;
    for (const item of page.items) {
      const id = idOf(item);
      if (ids.has(id)) throw new IncompleteListError("changed");
      ids.add(id);
      items.push(item);
    }
    if (page.next_cursor === null) {
      if (items.length !== total) throw new IncompleteListError("changed");
      return { items, total, pages, first };
    }
    if (page.next_cursor === "" || cursors.has(page.next_cursor) || items.length > total) {
      throw new IncompleteListError("changed");
    }
    cursors.add(page.next_cursor);
    cursor = page.next_cursor;
  }
}
