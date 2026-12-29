// PORT: copied from CSW frontend/src/lib/table/state.ts @ 0663c96 (sha256 7340eb203cd5e2f74b56a38d0d3a52db2c47839796e03fb9e0f91d83f3b3feaa).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
/**
 * A table's list state — sort, search, filters, page and page size — in the URL fragment (design contract §8.1.6,
 * implementation plan decision 1). The fragment is never sent to a server, so search text reaches no server or host
 * log; reload, back, forward and deep links restore it. Every value is validated against the table's own spec: an
 * invalid or unknown one is dropped and named, so the caller can correct the address (`replaceState`) and say what
 * was ignored. A page with several URL-state tables gives the secondary ones a key prefix (`<tableId>.`).
 */

export const PAGE_SIZES = [25, 50, 100] as const;
export type PageSize = (typeof PAGE_SIZES)[number];
export const MAX_SEARCH = 200;

export interface FilterSpec {
  readonly id: string;
  readonly label: string;
  /** The choices; "" (Any) is always allowed. */
  readonly options: readonly { readonly value: string; readonly label: string }[];
  /** Selected until the user chooses another option, "Any" included. */
  readonly defaultValue?: string;
}

export interface StateSpec {
  /** The sort values offered: an API key, or the key with a leading "-" for descending. */
  readonly sorts: readonly string[];
  readonly defaultSort: string;
  readonly filters: readonly FilterSpec[];
  readonly searchable: boolean;
  /** "" for the page's primary table, "<tableId>." for any other. */
  readonly prefix: string;
}

export interface ListState {
  readonly sort: string;
  readonly q: string;
  readonly size: PageSize;
  readonly page: number;
  readonly filters: Readonly<Record<string, string>>;
}

export function defaultState(spec: StateSpec): ListState {
  return {
    sort: spec.defaultSort,
    q: "",
    size: 25,
    page: 1,
    filters: Object.fromEntries(spec.filters.map((f) => [f.id, f.defaultValue ?? ""])),
  };
}

// The API's own rule for search text (backend api/paging.py SearchParam): no control characters.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/;

/** Whether `key` (a fragment parameter) belongs to the table with `prefix`. */
function owns(prefix: string, key: string): boolean {
  return prefix === "" ? !key.includes(".") : key.startsWith(prefix);
}

/** The state a fragment describes, and the names of the values it had to ignore. */
export function readState(spec: StateSpec, hash: string): { state: ListState; ignored: string[] } {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const d = defaultState(spec);
  const ignored: string[] = [];
  const filters: Record<string, string> = { ...d.filters };
  let { sort, q, size, page } = d;
  const known = new Set(["sort", "q", "size", "page", ...spec.filters.map((f) => f.id)]);
  for (const [key, value] of params) {
    if (!owns(spec.prefix, key)) continue;
    const name = key.slice(spec.prefix.length);
    if (!known.has(name) || (name === "q" && !spec.searchable)) {
      ignored.push("an unknown parameter");
    } else if (name === "sort") {
      if (spec.sorts.includes(value)) sort = value;
      else ignored.push("sort");
    } else if (name === "q") {
      const text = value.trim();
      if (text !== "" && text.length <= MAX_SEARCH && !CONTROL.test(text)) q = text;
      else ignored.push("search");
    } else if (name === "size") {
      const n = Number(value);
      if ((PAGE_SIZES as readonly number[]).includes(n) && String(n) === value) size = n as PageSize;
      else ignored.push("rows per page");
    } else if (name === "page") {
      if (/^[1-9]\d{0,5}$/.test(value)) page = Number(value);
      else ignored.push("page");
    } else {
      const filter = spec.filters.find((f) => f.id === name);
      if (filter && (value === "" || filter.options.some((o) => o.value === value))) filters[name] = value;
      else ignored.push(filter?.label.toLowerCase() ?? "an unknown parameter");
    }
  }
  return { state: { sort, q, size, page, filters }, ignored: [...new Set(ignored)] };
}

/** The fragment for `state`, keeping other tables' parameters as they are; defaults are left out. */
export function writeState(spec: StateSpec, state: ListState, hash: string): string {
  const d = defaultState(spec);
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  for (const key of [...params.keys()]) {
    if (owns(spec.prefix, key)) params.delete(key);
  }
  const set = (name: string, value: string) => {
    params.set(spec.prefix + name, value);
  };
  if (state.sort !== d.sort) set("sort", state.sort);
  if (state.q !== "") set("q", state.q);
  if (state.size !== d.size) set("size", String(state.size));
  if (state.page > 1) set("page", String(state.page));
  for (const f of spec.filters) {
    const value = state.filters[f.id] ?? "";
    if (value !== (d.filters[f.id] ?? "")) set(f.id, value);
  }
  const text = params.toString();
  return text === "" ? "" : `#${text}`;
}

/** Whether any filter or the search differs from the defaults (chips are shown, "· of M" applies). */
export function isFiltered(spec: StateSpec, state: ListState): boolean {
  const d = defaultState(spec);
  return state.q !== "" || spec.filters.some((f) => (state.filters[f.id] ?? "") !== (d.filters[f.id] ?? ""));
}
