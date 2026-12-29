// PORT: copied from CSW frontend/src/components/table/ListView.tsx @ 0663c96 (sha256 b2dd9e9fb941dc8eaf5a063be55baf08f108e431699ea2f665040da8a730c495).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
"use client";

/**
 * A list over a paged server API, with the suite's table behaviour (contract §5, §7, §8; implementation plan
 * decisions 1–4): filters, search and sort over the whole result set, applied as they change; every active filter as
 * a removable chip with "Clear all"; "N things · of M"; "Rows x–y of N", Previous / Next, "Page n of m", rows per
 * page 25/50/100; state in the URL fragment with a "Link corrected" notice; a real zero says so and offers
 * "Clear filters".
 *
 * Two ways to answer, never a page-only sort or filter:
 * - server mode: the API filters, searches and sorts; each page is a cursor (`limit` = rows per page), the cursor trail
 *   is kept in memory per query, and a deep link to page n reads pages 1..n-1 first;
 * - complete-walk mode, when a chosen filter has no API parameter (`local`) or the chosen sort has no API key (a
 *   column's `sortValue`, contract §8.4): every page of the API query is read (`walkLimit` at a time) and proven
 *   complete (`walkComplete`), then filtered, sorted by the column's typed value (ties on the id) and paged here.
 *   Without a local sort the API's order is kept as it was read.
 * Generic: no API types; the caller supplies fetch, columns and the states.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { sortComplete } from "@/lib/table/sort";
import { isFiltered, type ListState, PAGE_SIZES, type PageSize, type StateSpec } from "@/lib/table/state";
import { type CompleteList, IncompleteListError, MAX_WALK_PAGES, type PageLike, walkComplete } from "@/lib/table/walk";

import { ColumnsMenu, DataTable, sortKeyOf, type TableColumn, useColumnPrefs } from "./DataTable";
import { usePermissions } from "./permissions";
import { useListState } from "./useListState";
import { useScrollRestore } from "./useScrollRestore";

export interface FilterOption<T> {
  readonly value: string;
  readonly label: string;
  /** The API parameters this choice sends. */
  readonly api?: Readonly<Record<string, string>>;
  /** A choice the API cannot answer: decided per item over the complete list; null = cannot be decided. */
  readonly local?: (item: T, clock: string | null) => boolean | null;
}

export interface ListFilter<T> {
  readonly id: string;
  readonly label: string;
  readonly options: readonly FilterOption<T>[];
  readonly defaultValue?: string;
  /** No "Any" choice: one of the options is always chosen (the default when the address names none). */
  readonly required?: boolean;
}

export interface SortOption {
  /** An API sort value: a key, or "-key" for descending. */
  readonly value: string;
  readonly label: string;
}

export type ListColumn<T> = Omit<TableColumn<T>, "cell"> & {
  readonly cell: (item: T, clock: string | null) => React.ReactNode;
  /**
   * The API this build was generated from does not declare `sortKey` yet (owner O-1: the server key is being built).
   * Live, the column then sorts in the browser over the complete list, within the walk's bound, and is refused above
   * it or when completeness cannot be proven; it moves to the server key once the generated API declares it.
   */
  readonly serverKeyPending?: boolean | undefined;
};

/** A filter that cannot be decided for some item (for example a time window without a clock): no answer at all. */
export class UndecidableFilterError extends Error {
  constructor() {
    super("undecidable_filter");
    this.name = "UndecidableFilterError";
  }
}

type Query = Readonly<Record<string, string>>;

/** A browser-side sort that needs the answer's clock, asked of an answer without one. */
class NoClockError extends Error {
  constructor() {
    super("no_clock");
    this.name = "NoClockError";
  }
}

/** Why a browser-side sort was refused: the previous order stays, and the table says this (contract §8.4.2b). */
type Refusal = {
  readonly label: string;
  readonly reason: IncompleteListError["reason"] | "no_clock" | "withheld" | "server";
  readonly bound: number;
  /** The server's own explanation of a refused sort (reason, limit, supported narrowing). */
  readonly text?: string | undefined;
};

/** What the API refused that the list can recover from (ADG): a sort it cannot answer completely, or a cursor that no longer applies. */
export type ServerRefusal = { readonly kind: "sort"; readonly text: string } | { readonly kind: "cursor" };

function refusalText({ label, reason, bound, text }: Refusal): string {
  if (reason === "server") return text ?? `Sorting by ${label} is not available for this list. The previous order is kept.`;
  if (reason === "withheld") return `Sorting by ${label} is not available to your role: its values are withheld for your role on every row, so they cannot order anything. The previous order is kept.`;
  const needs = `Sorting by ${label} needs the whole list read in your browser, and`;
  const server = "the server cannot sort by this column yet. Search or filter to a shorter list, then sort again. The previous order is kept.";
  if (reason === "too_long") return `${needs} this list is longer than ${bound.toLocaleString("en-US")} rows; ${server}`;
  if (reason === "no_total") return `${needs} this list does not report its size (it is longer than one page); ${server}`;
  if (reason === "changed") return `${needs} the list changed while it was being read, so no complete order could be proven. Try again, or search or filter first so less has to be read. The previous order is kept.`;
  return `Sorting by ${label} needs the time the server answered at, which this response did not give. Choose another order from the Sort menu, or reload the page. The previous order is kept.`;
}

export interface ListViewProps<T, P extends PageLike<T>> {
  /** Plural and singular nouns: "certificates", "certificate". */
  readonly what: string;
  readonly noun: string;
  /** The table's accessible name (default: the plural noun). */
  readonly caption?: string | undefined;
  readonly fetch: (query: Query, cursor: string | null, limit: number) => Promise<P>;
  readonly fixed?: Readonly<Record<string, string | undefined>> | undefined;
  readonly filters?: readonly ListFilter<T>[] | undefined;
  readonly sorts?: readonly SortOption[] | undefined;
  /**
   * Every column's `sortKey` is a key the API sorts by (owner SD-S1, live data). Without it only `sorts`' keys are, and
   * a column with a `sortValue` and no such key is sorted in the browser over the complete list (a static demo).
   */
  readonly serverSortKeys?: boolean | undefined;
  readonly defaultSort?: string | undefined;
  /** The Sort menu's words for a default order that no sort option names (the API's own order, as it lists it). */
  readonly defaultSortLabel?: string | undefined;
  readonly searchable?: boolean | undefined;
  readonly searchPlaceholder?: string | undefined;
  /** Send no `sort` while the view is in its initial state (the API's default order, as first captured). */
  readonly sortParamOnlyWhenChanged?: boolean | undefined;
  /** Never send the default order as a `sort` (the API's own order, as captured); only a chosen other order is sent. */
  readonly omitDefaultSort?: boolean | undefined;
  /** "" for the page's primary table, "<tableId>." for another URL-state table, null to keep state in memory. */
  readonly urlPrefix?: string | null | undefined;
  readonly idOf?: ((item: T) => string) | undefined;
  /** The clock a page was answered at (for time windows and time left); never the browser's. */
  readonly clockOf?: ((page: P) => string | null) | undefined;
  /** A table with column preferences under `prefsKey`, or a caller-rendered table. */
  readonly table?: { readonly prefsKey: string; readonly columns: readonly ListColumn<T>[] } | undefined;
  readonly render?: ((items: readonly T[]) => React.ReactNode) | undefined;
  /** A fixed page size for an API whose page size is not the reader's choice (no "Rows per page"). */
  readonly pageSize?: number | undefined;
  /** Rows per request when reading the whole list (default: the fixed `pageSize` — a captured list's page — else 200). */
  readonly walkLimit?: number | undefined;
  readonly renderLoading: () => React.ReactNode;
  readonly renderError: (error: unknown) => React.ReactNode;
  /** Shown above the results, from the first page read (a "computed in your browser" label). */
  readonly renderNote?: ((page: P) => React.ReactNode) | undefined;
  /** A search the API refused as unsafe to keep: it is removed from the address with replaceState. */
  readonly isRefusedSearch?: ((error: unknown) => boolean) | undefined;
  /** A sort the server cannot answer completely keeps the previous order and page; a stale cursor restarts at page 1 (ADG). */
  readonly refusalOf?: ((error: unknown) => ServerRefusal | null) | undefined;
  /** A row that opens in place to show its detail (ADG Changes). */
  readonly expansion?: { readonly label: (item: T) => string; readonly render: (item: T) => React.ReactNode } | undefined;
}

interface View<T, P> {
  readonly items: readonly T[];
  readonly total: number | null;
  readonly page: number;
  readonly hasNext: boolean;
  readonly first: P;
  readonly walked: {
    readonly total: number;
    readonly pages: number;
    readonly filtered: boolean;
    readonly sorted: boolean;
  } | null;
  readonly of: number | null;
}

const NO_FIXED: Readonly<Record<string, string | undefined>> = Object.freeze({});
const pagesOf = (total: number, size: number) => Math.max(1, Math.ceil(total / size));

export function ListView<T, P extends PageLike<T>>(props: ListViewProps<T, P>) {
  const {
    what,
    noun,
    fetch,
    fixed = NO_FIXED,
    filters = [],
    sorts = [],
    searchable = true,
    urlPrefix = null,
  } = props;
  const defaultSort = props.defaultSort ?? sorts[0]?.value ?? "";
  // A column whose field the caller may not see on any row does not sort (owner decision SD-S4): it is neither offered
  // nor applied, its header says why, and a link that asks for it is refused with that reason.
  const permissions = usePermissions();
  const { table, deniedSorts } = useMemo(() => {
    const denied = new Map<string, string>();
    if (!props.table || permissions === null) return { table: props.table, deniedSorts: denied };
    const columns = props.table.columns.map((c) => {
      if (c.withheldWithout === undefined || permissions.includes(c.withheldWithout)) return c;
      const key = sortKeyOf(c);
      if (key !== undefined) denied.set(key, c.label);
      const { sortKey: _k, sortValue: _v, ...rest } = c;
      return { ...rest, sortNote: "Not sortable: withheld for your role" };
    });
    return { table: { ...props.table, columns }, deniedSorts: denied };
  }, [props.table, permissions]);
  const sortsAllowed = useMemo(() => sorts.filter((s) => !deniedSorts.has(s.value.replace(/^-/, ""))), [sorts, deniedSorts]);
  // Every column with a typed value the API cannot sort by sorts in the browser over the whole list (contract §8.4).
  const { allSorts, localSorts, sortColumns } = useMemo(() => {
    const sorts = sortsAllowed;
    // Live (`serverSortKeys`), a column's `sortKey` is the API's key for it: the API sorts, never a browser walk.
    const api = new Set([
      ...sorts.map((s) => s.value.replace(/^-/, "")),
      ...(props.serverSortKeys ? (table?.columns ?? []).flatMap((c) => (c.sortKey === undefined || c.serverKeyPending ? [] : [c.sortKey])) : []),
    ]);
    const local = new Map<string, NonNullable<ListColumn<T>["sortValue"]>>();
    const byKey = new Map<string, ListColumn<T>>();
    const extra: SortOption[] = [];
    const offered = new Set(sorts.map((s) => s.value));
    for (const c of table?.columns ?? []) {
      const key = sortKeyOf(c);
      if (key === undefined) continue;
      const [up, down] = c.sortLabels ?? ["ascending", "descending"];
      if (!api.has(key)) {
        if (!c.sortValue) continue;
        local.set(key, c.sortValue);
        byKey.set(key, c);
      }
      // A header toggles both directions: offer those the Sort menu lacks, the first click's first. Columns that share
      // a key (Expires, Expiration and Time left: one instant) offer it once.
      const pair = [
        { value: key, label: `${c.label}, ${up}` },
        { value: `-${key}`, label: `${c.label}, ${down}` },
      ];
      for (const s of c.sortFirst === "desc" ? pair.reverse() : pair) {
        if (offered.has(s.value)) continue;
        offered.add(s.value);
        extra.push(s);
      }
    }
    const all = [...sorts, ...extra];
    // A default order that is no column's and no option's (the API's own, as listed): offered first, by name.
    if (all.length > 0 && !all.some((s) => s.value === defaultSort)) all.unshift({ value: defaultSort, label: props.defaultSortLabel ?? "As listed" });
    return { allSorts: all, localSorts: local, sortColumns: byKey };
  }, [sortsAllowed, table, defaultSort, props.defaultSortLabel, props.serverSortKeys]);
  const spec: StateSpec = useMemo(
    () => ({
      // A refused sort stays a known value, so its link is refused with the reason rather than "corrected".
      sorts: [...allSorts.map((s) => s.value), ...[...deniedSorts.keys()].flatMap((k) => [k, `-${k}`])],
      defaultSort,
      filters: filters.map((f) => ({
        id: f.id,
        label: f.label,
        options: f.options,
        ...(f.defaultValue ? { defaultValue: f.defaultValue } : {}),
      })),
      searchable,
      prefix: urlPrefix ?? "",
    }),
    [allSorts, deniedSorts, defaultSort, filters, searchable, urlPrefix],
  );
  const { state, corrected, set, correct } = useListState(spec, urlPrefix !== null);
  // The state as of the last render, for handlers that run later (the debounced search).
  const latest = useRef(state);
  useLayoutEffect(() => {
    latest.current = state;
  });

  // What the API is asked, and what is decided here over the complete list.
  const localSort = localSorts.get(state.sort.replace(/^-/, ""));
  const { query, base, locals, localChoices } = useMemo(() => {
    const q: Record<string, string> = {};
    for (const [k, v] of Object.entries(fixed)) if (v) q[k] = v;
    const baseQuery: Record<string, string> = { ...q };
    const local: ((item: T, clock: string | null) => boolean | null)[] = [];
    const localChoices: string[] = [];
    for (const f of filters) {
      const option = f.options.find((o) => o.value === state.filters[f.id]);
      if (option?.api) Object.assign(q, option.api);
      // "· of M" compares with the list's default view, so a default (Findings: status open) stays in it (review R-4).
      const byDefault = f.defaultValue ? f.options.find((o) => o.value === f.defaultValue) : undefined;
      if (byDefault?.api) Object.assign(baseQuery, byDefault.api);
      if (option?.local) {
        local.push(option.local);
        localChoices.push(`${f.id}=${option.value}`);
      }
    }
    if (state.q) q.q = state.q;
    const initial = !isFiltered(spec, state) && state.sort === defaultSort;
    const bare = props.omitDefaultSort === true && state.sort === defaultSort;
    // A browser-side sort reads the list in the API's default order, sent exactly as the default view sends it (the
    // hosted demo holds those requests: a filtered captured list carries its sort, an unfiltered one may not).
    const browserSort = localSorts.has(state.sort.replace(/^-/, ""));
    if (browserSort) {
      const unfiltered = !isFiltered(spec, state);
      if (defaultSort && !props.omitDefaultSort && !(props.sortParamOnlyWhenChanged && unfiltered)) q.sort = defaultSort;
    } else if (state.sort && !bare && !(props.sortParamOnlyWhenChanged && initial)) q.sort = state.sort;
    if (defaultSort && !props.sortParamOnlyWhenChanged && !props.omitDefaultSort) baseQuery.sort = defaultSort;
    return { query: q, base: baseQuery, locals: local, localChoices };
  }, [fixed, filters, state, spec, defaultSort, localSorts, props.sortParamOnlyWhenChanged, props.omitDefaultSort]);

  const sortLabel = (value: string) => allSorts.find((o) => o.value === value)?.label ?? value;
  const trails = useRef(new Map<string, (string | null)[]>());
  // The order and page last shown: where a refused sort returns to (the page only once something was shown).
  const lastSort = useRef(defaultSort);
  const lastPage = useRef<number | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const walks = useRef(new Map<string, Promise<CompleteList<T, P>>>());
  const [view, setView] = useState<{ key: string; view?: View<T, P>; error?: unknown } | null>(null);
  const size = props.pageSize ?? state.size;
  // The browser-side choices by value, not count: switching one window for another must refetch (review R-1).
  const sortChoice = localSort ? state.sort : "";
  const queryKey = JSON.stringify([query, localChoices, sortChoice, size, state.page]);
  const { idOf, clockOf } = props;
  // A sort on a field withheld from the caller on every row (SD-S4) is refused, never asked of the API.
  const deniedLabel = deniedSorts.get(state.sort.replace(/^-/, ""));
  if (deniedLabel !== undefined && (refusal?.reason !== "withheld" || refusal.label !== deniedLabel)) {
    setRefusal({ label: deniedLabel, reason: "withheld", bound: 0 });
  }

  useEffect(() => {
    let active = true;
    if (deniedLabel !== undefined) {
      // Back to the order and page last shown.
      const revert = lastSort.current !== state.sort ? lastSort.current : defaultSort;
      set({ ...latest.current, sort: revert, page: lastPage.current ?? latest.current.page }, { replace: true });
      return;
    }
    const filtered = isFiltered(spec, state);
    const ofTotal = filtered
      ? fetch(base, null, size).then(
          (p) => p.total,
          () => null,
        )
      : Promise.resolve(null);

    async function serverPage(): Promise<View<T, P>> {
      const key = JSON.stringify([query, size]);
      const trail = trails.current.get(key) ?? [null];
      trails.current.set(key, trail);
      let n = state.page;
      while (trail.length < n) {
        const p = await fetch(query, trail[trail.length - 1] ?? null, size);
        if (p.total !== null) n = Math.min(n, pagesOf(p.total, size));
        if (p.next_cursor === null) n = Math.min(n, trail.length);
        if (trail.length >= n) break;
        trail.push(p.next_cursor);
      }
      const p = await fetch(query, trail[n - 1] ?? null, size);
      if (p.next_cursor !== null && trail.length === n) trail.push(p.next_cursor);
      return {
        items: p.items,
        total: p.total,
        page: n,
        hasNext: p.next_cursor !== null,
        first: p,
        walked: null,
        of: await ofTotal,
      };
    }

    async function walkedPage(): Promise<View<T, P>> {
      if (!idOf) throw new Error("a local filter or sort needs idOf");
      const key = JSON.stringify(query);
      let walk = walks.current.get(key);
      if (walk === undefined) {
        walk = walkComplete<T, P>(async (cursor) => {
          const p = await fetch(query, cursor, props.walkLimit ?? props.pageSize ?? 200);
          // A first page with nothing after it is one answer, so its rows are its total: some lists
          // report no total (watch runs, snapshots, histories). A longer list without one is refused by the walk.
          return cursor === null && p.next_cursor === null && p.total === null ? { ...p, total: p.items.length } : p;
        }, idOf);
        walks.current.set(key, walk);
        walk.catch(() => walks.current.delete(key));
      }
      const list = await walk;
      const clock = clockOf ? clockOf(list.first) : null;
      if (localSort && clock === null && sortColumns.get(state.sort.replace(/^-/, ""))?.sortNeedsClock) throw new NoClockError();
      const filtered = list.items.filter((item) =>
        locals.every((decide) => {
          const yes = decide(item, clock);
          if (yes === null) throw new UndecidableFilterError();
          return yes;
        }),
      );
      const matched = localSort
        ? sortComplete(filtered, (item, descending) => localSort(item, clock, descending), idOf, state.sort.startsWith("-"))
        : filtered;
      const n = Math.min(state.page, pagesOf(matched.length, size));
      return {
        items: matched.slice((n - 1) * size, n * size),
        total: matched.length,
        page: n,
        hasNext: n * size < matched.length,
        first: list.first,
        walked: { total: list.total, pages: list.pages, filtered: locals.length > 0, sorted: localSort !== undefined },
        of: await ofTotal,
      };
    }

    (locals.length > 0 || localSort ? walkedPage() : serverPage()).then(
      (result) => {
        if (!active) return;
        if (result.page !== state.page) correct({ ...latest.current, page: result.page }, ["page"]);
        lastSort.current = state.sort;
        lastPage.current = result.page;
        setView({ key: JSON.stringify([query, localChoices, sortChoice, size, result.page]), view: result });
      },
      (error: unknown) => {
        if (!active) return;
        const server = props.refusalOf?.(error) ?? null;
        // A refused sort always takes this branch, whatever changed: the sort, or a narrowing under the same sort.
        // With the sort unchanged there is no previous order to return to, so the list's default order stands.
        const back = lastSort.current !== state.sort ? lastSort.current : defaultSort;
        if (server?.kind === "sort" && back !== state.sort) {
          setRefusal({ label: sortLabel(state.sort), reason: "server", bound: 0, text: server.text });
          set({ ...latest.current, sort: back, page: lastPage.current ?? 1 }, { replace: true });
          return;
        }
        if (server?.kind === "cursor" && state.page > 1) {
          trails.current.clear();
          correct({ ...latest.current, page: 1 }, ["page"]);
          return;
        }
        // A browser-side sort that cannot be answered in full is refused: the previous order stays, the address
        // loses the sort (replaceState), and a notice says why (contract §8.4.2b). A local filter still has no answer.
        const column = sortColumns.get(state.sort.replace(/^-/, ""));
        const revert = lastSort.current !== state.sort ? lastSort.current : defaultSort;
        if (column && locals.length === 0 && revert !== state.sort && (error instanceof IncompleteListError || error instanceof NoClockError)) {
          setRefusal({
            label: column.label,
            reason: error instanceof IncompleteListError ? error.reason : "no_clock",
            bound: (props.walkLimit ?? props.pageSize ?? 200) * MAX_WALK_PAGES,
          });
          // Back to the page the reader was on, not page 1 (delta review N-2).
          set({ ...latest.current, sort: revert, page: lastPage.current ?? 1 }, { replace: true });
          return;
        }
        setView({ key: queryKey, error });
      },
    );
    return () => {
      active = false;
    };
    // queryKey stands for query, locals, size and page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey, fetch, idOf, clockOf]);

  // A search the API refused as secret-like leaves the address at once, so no history entry keeps it.
  const current = view?.key === queryKey ? view : null;
  const [searchRemoved, setSearchRemoved] = useState(false);
  const refused = current?.error !== undefined && props.isRefusedSearch?.(current.error) === true && state.q !== "";
  if (refused && !searchRemoved) setSearchRemoved(true);
  useEffect(() => {
    if (refused) set({ ...latest.current, q: "", page: 1 }, { replace: true });
  }, [refused, set]);

  const columnSpecs = useMemo(
    () => table?.columns.map(({ id, label, mandatory, visible }) => ({ id, label, mandatory, visible })) ?? [],
    [table],
  );
  const [prefs, setPrefs] = useColumnPrefs(table?.prefsKey ?? "", columnSpecs);

  const change = (next: Partial<ListState>, replace = false) => {
    setSearchRemoved(false);
    setRefusal(null);
    set({ ...latest.current, page: 1, ...next }, { replace });
  };
  const clearAll = () => {
    change({ q: "", filters: Object.fromEntries(filters.map((f) => [f.id, ""])) });
  };

  const shown = current?.view;
  // The page's own list (not an embedded one) restores its scroll position on return from a detail page.
  useScrollRestore(urlPrefix === "", shown !== undefined);
  const clock = shown && clockOf ? clockOf(shown.first) : null;
  // Without the answer's clock, a clock-dependent order (Expiration, Time left) is neither offered nor applied.
  const clockless = shown !== undefined && clock === null;
  const offered = clockless ? allSorts.filter((o) => !sortColumns.get(o.value.replace(/^-/, ""))?.sortNeedsClock) : allSorts;
  const active = filters.filter((f) => (state.filters[f.id] ?? "") !== "");
  const filteredNow = active.length > 0 || state.q !== "";
  const tableRef = useRef<HTMLDivElement>(null);

  return (
    <div className="dt">
      {searchable || filters.length > 0 || allSorts.length > 0 || table ? (
        <form
          className="toolbar"
          role="search"
          aria-label={`Search ${what}`}
          onSubmit={(event) => {
            event.preventDefault();
          }}
        >
          {filters.map((f) => (
            <label key={f.id} className="fl">
              {f.label}
              <select
                name={f.id}
                value={state.filters[f.id] ?? ""}
                onChange={(event) => {
                  change({ filters: { ...latest.current.filters, [f.id]: event.currentTarget.value } });
                }}
              >
                {f.required ? null : <option value="">Any</option>}
                {f.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          ))}
          {searchable ? (
            <SearchBox
              placeholder={props.searchPlaceholder}
              value={state.q}
              onSearch={(q) => {
                change({ q }, true);
              }}
            />
          ) : null}
          {allSorts.length > 0 ? (
            <label className="fl">
              Sort
              <select
                name="sort"
                value={state.sort}
                onChange={(event) => {
                  change({ sort: event.currentTarget.value });
                }}
              >
                {offered.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {table ? <ColumnsMenu columns={columnSpecs} prefs={prefs} onChange={setPrefs} /> : null}
        </form>
      ) : null}

      {corrected.length > 0 ? (
        <div className="notice" role="status">
          <b>Link corrected.</b>{" "}
          <span>
            Ignored {corrected.join(", ")}: not valid for this list. Showing the nearest valid view; nothing below is a
            result of the ignored value.
          </span>
        </div>
      ) : null}
      {refusal ? (
        <div className="notice" role="status">
          <b>Sort not applied.</b> <span>{refusalText(refusal)}</span>
        </div>
      ) : null}
      {searchRemoved ? (
        <div className="notice" role="status">
          <b>Search removed.</b>{" "}
          <span>
            The server refused it as secret-like input; it was not stored, and it is no longer in the address.
          </span>
        </div>
      ) : null}

      {current?.error !== undefined ? (
        props.renderError(current.error)
      ) : shown === undefined ? (
        props.renderLoading()
      ) : (
        <>
          {props.renderNote?.(shown.first)}
          {shown.walked ? (
            <p className="computed" role="note">
              {shown.walked.filtered && shown.walked.sorted
                ? "Filtered and sorted"
                : shown.walked.sorted
                  ? "Sorted"
                  : "Filtered"}{" "}
              in your browser over all {shown.walked.total} {shown.walked.total === 1 ? noun : what} the query returned,
              read in full ({shown.walked.pages} of {shown.walked.pages} pages, checked complete).
            </p>
          ) : null}
          <div className="resultbar" aria-live="polite">
            {shown.total !== null ? (
              <span className="count">
                {shown.total} {shown.total === 1 ? noun : what}
                {filteredNow && shown.of !== null && shown.of > shown.total ? ` · of ${String(shown.of)}` : ""}
              </span>
            ) : null}
            {active.map((f) => (
              <span key={f.id} className="chip">
                {f.label}: <b>{f.options.find((o) => o.value === state.filters[f.id])?.label}</b>
                <button
                  type="button"
                  className="x"
                  aria-label={`Remove filter ${f.label}`}
                  onClick={() => {
                    change({ filters: { ...latest.current.filters, [f.id]: "" } });
                  }}
                >
                  ×
                </button>
              </span>
            ))}
            {state.q ? (
              <span className="chip">
                Search: <b>{state.q}</b>
                <button
                  type="button"
                  className="x"
                  aria-label="Remove search"
                  onClick={() => {
                    change({ q: "" });
                  }}
                >
                  ×
                </button>
              </span>
            ) : null}
            {filteredNow ? (
              <button type="button" className="linkbtn" onClick={clearAll}>
                Clear all
              </button>
            ) : null}
          </div>
          <div ref={tableRef} className="table-wrap">
            {shown.items.length === 0 ? (
              <div className="state state-empty">
                <p className="state-title">No {what} match</p>
                {filteredNow ? (
                  <div className="state-detail">
                    {shown.of !== null ? `Zero of all ${String(shown.of)} ${what}. ` : null}
                    <button type="button" className="linkbtn" onClick={clearAll}>
                      Clear filters
                    </button>
                  </div>
                ) : null}
              </div>
            ) : table ? (
              <DataTable
                caption={props.caption ?? what}
                columns={table.columns.map(({ sortValue, sortKey, serverKeyPending: _p, ...c }) => ({
                  ...c,
                  ...(clockless && c.sortNeedsClock ? {} : { sortValue, sortKey }),
                  cell: (item: T) => c.cell(item, clock),
                }))}
                prefs={prefs}
                onPrefs={setPrefs}
                rows={shown.items}
                rowKey={idOf ?? ((item) => String(shown.items.indexOf(item)))}
                expansion={props.expansion}
                sort={state.sort}
                onSort={(sort) => {
                  change({ sort });
                }}
              />
            ) : (
              props.render?.(shown.items)
            )}
          </div>
          {shown.items.length > 0 ? (
            <Pager
              what={what}
              view={shown}
              size={size}
              pageSizes={props.pageSize === undefined}
              onPage={(page) => {
                set({ ...latest.current, page });
                const top = tableRef.current;
                if (top && "scrollIntoView" in top) top.scrollIntoView({ block: "start" });
              }}
              onSize={(size) => {
                change({ size });
              }}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

function SearchBox({
  placeholder,
  value,
  onSearch,
}: {
  placeholder: string | undefined;
  value: string;
  onSearch: (q: string) => void;
}) {
  const [text, setText] = useState(value);
  const [shownValue, setShownValue] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hintId = useId();
  // The search changed elsewhere (a chip removed, "Clear all", the back button): show it.
  if (shownValue !== value) {
    setShownValue(value);
    setText(value);
  }
  useEffect(
    () => () => {
      clearTimeout(timer.current);
    },
    [],
  );
  const apply = (next: string) => {
    clearTimeout(timer.current);
    if (next.trim() !== value) onSearch(next.trim());
  };
  return (
    <label className="fl">
      Search
      <input
        name="q"
        type="search"
        maxLength={200}
        autoComplete="off"
        placeholder={placeholder === undefined ? undefined : "Search"}
        aria-describedby={placeholder === undefined ? undefined : hintId}
        value={text}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setText(next);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            apply(next);
          }, 300);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") apply(event.currentTarget.value);
        }}
      />
      {placeholder === undefined ? null : (
        <span id={hintId} className="search-hint">
          {placeholder}
        </span>
      )}
    </label>
  );
}

function Pager<T, P>({
  what,
  view,
  size,
  pageSizes,
  onPage,
  onSize,
}: {
  what: string;
  view: View<T, P>;
  size: number;
  pageSizes: boolean;
  onPage: (page: number) => void;
  onSize: (size: PageSize) => void;
}) {
  const from = (view.page - 1) * size + 1;
  const pages = view.total === null ? null : pagesOf(view.total, size);
  return (
    <div className="pager">
      <nav className="pager-in" aria-label={`${what} pages`}>
        <span>
          Rows {from}–{from + view.items.length - 1}
          {view.total === null ? "" : ` of ${String(view.total)}`}
        </span>
        <button
          className="button button-secondary"
          type="button"
          aria-label="Previous page"
          disabled={view.page <= 1}
          onClick={() => {
            onPage(view.page - 1);
          }}
        >
          Previous
        </button>
        <span>
          Page {view.page}
          {pages === null ? "" : ` of ${String(pages)}`}
        </span>
        <button
          className="button button-secondary"
          type="button"
          aria-label="Next page"
          disabled={!view.hasNext}
          onClick={() => {
            onPage(view.page + 1);
          }}
        >
          Next
        </button>
      </nav>
      {pageSizes ? (
        <label className="fl">
          Rows per page
          <select
            value={size}
            onChange={(event) => {
              onSize(Number(event.currentTarget.value) as PageSize);
            }}
          >
            {PAGE_SIZES.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  );
}
