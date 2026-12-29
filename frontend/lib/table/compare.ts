/**
 * The three comparison helpers the copied `sort.ts` needs. CSW keeps them in `lib/api/listSemantics.ts`, which is
 * CSW's own API model and is not copied (D-ADG-7). The bodies are CSW's, from the pinned commit 0663c96; ADG's
 * server order is the contract (PLAN §1: missing last in both directions, ties on the record key).
 *
 * Text order: letters and digits first, punctuation only to break a tie, matching a UTF-8 database collation. ADG's
 * production collation is not yet qualified (PQ-1, D-ADG-8); until it is, the browser order of a complete set is
 * only as exact as that assumption, and a server-sorted list never depends on it.
 */

type Sortable = string | number | readonly [number, number];

/** An ISO timestamp as [epoch milliseconds, extra microseconds]: Postgres keeps microseconds, a JS Date does not. */
export function timeKey(iso: string): readonly [number, number] {
  const ms = Date.parse(iso);
  const fraction = /\.(\d+)/.exec(iso)?.[1] ?? "";
  return [ms, Number(fraction.slice(3, 6).padEnd(3, "0"))];
}

const letters = new Intl.Collator("en-US", { usage: "sort", ignorePunctuation: true });
const everything = new Intl.Collator("en-US", { usage: "sort" });

export function compareSortable(a: Sortable, b: Sortable): number {
  if (typeof a === "string" && typeof b === "string") return letters.compare(a, b) || everything.compare(a, b);
  if (typeof a === "number" && typeof b === "number") return a - b;
  const [x, y] = [a as readonly [number, number], b as readonly [number, number]];
  return x[0] - y[0] || x[1] - y[1];
}

/** Record keys (SIDs, share keys, UNC paths) compare case-insensitively by code point: a stable, total tie-break. */
export function compareIds(a: string, b: string): number {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
}
