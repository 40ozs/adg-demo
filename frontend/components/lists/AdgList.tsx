"use client";

/**
 * ADG's binding of the shared list (`components/table/ListView`, copied from CSW) to a server-sorted ADG list.
 *
 * The page is a server component: it authorizes the viewer and renders the frame (title, caveats). This client
 * component fetches every page through the GET-only proxy (`lib/api/browser.ts`), so the browser never holds a token
 * and never reads a path the proxy does not allow. The API filters, searches and sorts over the complete authorized
 * result set; this binding sorts nothing. A column without an API key is not sortable (it is listed in
 * `TABLE-INVENTORY.csv` as pending), never sorted over the page in hand.
 */
import { useCallback, useLayoutEffect, useMemo, useState } from "react";

import { ApiRequestError, fetchListPage, type ListPage, type Query } from "@/lib/api/browser";
import type { PageInfo } from "@/lib/contracts";
import { TIMEOUT_EXPLANATION } from "@/lib/state";
import { applyLegacyLink } from "@/lib/table/legacy-links";
import { prefsKey } from "@/lib/table/prefs";

import { type ListColumn, type ListFilter, ListView, type ServerRefusal } from "../table/ListView";
import { describeNarrowing, type NarrowingSpec, NarrowingPanel, useNarrowing } from "./Narrowing";

export type { ListColumn, ListFilter };

/** What a search must be to reach the API (PLAN 1: 2–256 characters). */
export const MIN_SEARCH = 2;

/**
 * What a per-list search (`q`) matches, in words (SEARCH-FIELDS.md): a case-insensitive substring in any of the fields
 * the list reads, together with every filter, the sort and the page.
 */
export const substringHelp = (fields: string): string =>
  `Search finds text anywhere in: ${fields}. Not case sensitive; at least ${String(MIN_SEARCH)} characters; it combines with the filters and the sort.`;

class ShortSearchError extends Error {
  constructor(readonly least: number = MIN_SEARCH) {
    super("short_search");
    this.name = "ShortSearchError";
  }
}

const REASONS: Record<string, string> = {
  not_offered: "this view cannot be ordered by that column yet",
  candidate_limit: "ordering by it needs every candidate evaluated, and there are more candidates than the limit allows",
  truncated: "the answer was cut off at its limit, so no complete ordering by it exists",
  window_too_large: "the window is larger than one request may classify",
};

// The server names its narrowing in API syntax; the reader gets the on-screen control instead. An unknown phrase stays as the server wrote it.
const NARROWING_WORDS: readonly (readonly [RegExp, string])[] = [
  [/^a name key \(/, "sort by a name column (the Sort menu) instead of the engine's columns"],
  [/^server= /, "name one server in the Server field"],
  [/^share= /, "give the start of a share name in the Share field"],
  [/^path_prefix= /, "give a directory in the Path prefix field"],
  [/^members=users/, "set Members to Accounts only"],
  [/^sort=-at$/, "sort by Newest recorded first"],
  [/^a shorter from\/to window$/, "choose a shorter window"],
  [/^scope=direct$/, "list the direct members only"],
  [/^include=users$/, "set Member kinds to Users only"],
  [/^max_(depth|nodes|edges)$/, "ask for a smaller traversal"],
  [/^(server|share|directory)$/, "scope the changes to one server, share or directory"],
];
const narrowingWords = (text: string): string => NARROWING_WORDS.find(([pattern]) => pattern.test(text))?.[1] ?? text;

const number = (value: unknown): string | null => (typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : null);

// An evaluation limit refuses an order, never an answer: said under every refusal that came from evaluating or walking (A-7).
const NOT_AN_ANSWER = "This is a limit on ordering the list. It says nothing about who has access, and it is not a finding of no access.";

/** The server's refusal of a sort in words: why, the limit and count when it names them, and what narrows it. */
export function sortRefusalText(error: ApiRequestError): string {
  const detail = error.details.find((d) => d.field === "sort") ?? error.details[0];
  // `limit` is "cap" or "time_budget" on the evaluate-all lists: which one ran out, not a number. The server sends both under
  // `candidate_limit`; running out of time is a computational limit, not "more candidates than the limit allows" (A-7).
  const timedOutFirst = detail?.issue === "candidate_limit" && detail.limit === "time_budget";
  const reason = timedOutFirst
    ? "ordering by it needs every candidate evaluated, and that ran out of time"
    : detail?.issue === undefined
      ? undefined
      : (REASONS[detail.issue] ?? detail.issue.replaceAll("_", " "));
  const cap = number(detail?.cap ?? detail?.scan_budget ?? detail?.limit);
  const seconds = number(detail?.budget_seconds);
  const found = detail?.count ?? detail?.candidates;
  // Counting stopped at cap + 1 (`candidates_exact: false`): that is a bound, so it is "more than", never the count.
  const count = detail?.candidates_exact === false ? (cap !== null ? `more than ${cap}` : typeof found === "number" ? `more than ${number(found - 1) ?? ""}` : null) : number(found);
  const timedFacts = [count !== null ? `${count} candidates` : null, seconds !== null ? `${seconds} seconds` : null].filter((s) => s !== null);
  const numbers = timedOutFirst
    ? timedFacts.length > 0
      ? ` (${timedFacts.join(", ")})`
      : ""
    : cap !== null && count !== null
      ? ` (limit ${cap}, ${count} found)`
      : cap !== null
        ? ` (limit ${cap})`
        : "";
  const narrowing = detail?.narrowing ?? [];
  const keys = detail?.allowed_keys ?? [];
  // The changes API names no narrowing of its own: the window is what makes the answer too large.
  const shorter =
    detail?.issue === "window_too_large" && narrowing.length === 0
      ? "To order it, choose a shorter window, or name one server, share, directory, identity or group."
      : "";
  return [
    `The server cannot order this list by that column${reason ? `: ${reason}${numbers}` : ""}.`,
    narrowing.length > 0 ? `To order it, narrow it first: ${[...new Set(narrowing.map(narrowingWords))].join("; ")}.` : "",
    shorter,
    keys.length > 0 ? `It sorts by: ${keys.join(", ")}.` : "",
    detail?.issue === "candidate_limit" || detail?.issue === "truncated" ? NOT_AN_ANSWER : "",
    "The previous order and page are kept.",
  ]
    .filter((s) => s !== "")
    .join(" ");
}

export function refusalOf(error: unknown): ServerRefusal | null {
  if (!(error instanceof ApiRequestError)) return null;
  if (error.code === "sort_not_available" || error.code === "invalid_sort") return { kind: "sort", text: sortRefusalText(error) };
  if (error.code === "invalid_cursor") return { kind: "cursor" };
  return null;
}

/** Why a list could not be read, said for the reader (never the raw response). */
export function ListError({ error, what }: { error: unknown; what: string }) {
  if (error instanceof ShortSearchError) {
    return (
      <div className="state state-empty" role="status">
        <p className="state-title">Search needs at least {error.least} characters</p>
        <p className="state-detail">Nothing is shown rather than a result for part of a word. Type more, or remove the search.</p>
      </div>
    );
  }
  const status = error instanceof ApiRequestError ? error.status : null;
  // The API stopped the read at its own deadline (503 query_timeout), or the gateway did (502, 504): a computational limit.
  const timedOut = status === 504 || status === 502 || (error instanceof ApiRequestError && error.code === "query_timeout");
  const title =
    status === 401
      ? "Your session has ended"
      : status === 403
        ? `Your account cannot see these ${what}`
        : timedOut
          ? "ADG did not answer in time"
          : `The ${what} could not be read`;
  const detail =
    status === 401
      ? "Sign in again to continue. Nothing was lost."
      : status === 403 && error instanceof ApiRequestError
        ? `${error.message} Ask an administrator for the access it names. This says nothing about whether any ${what} exist.`
        : timedOut
          ? TIMEOUT_EXPLANATION
          : error instanceof ApiRequestError && error.code === "validation_failed"
            ? "The search, filter or sort in the address is one this list does not accept, so nothing was read. Remove the last change you made, or clear the search and filters."
            : error instanceof ApiRequestError
              ? error.message
              : "The request failed before an answer arrived. Nothing here is a count of zero.";
  return (
    <div className="banner banner-error" role="alert">
      <h2>{title}</h2>
      <p>{detail}</p>
      {error instanceof ApiRequestError && error.requestId ? <p className="muted">Request <code>{error.requestId}</code></p> : null}
    </div>
  );
}

/** A lower bound or a cut-off is said above the table, never shown as a total (D-ADG-4). */
export function TotalNote({ page, what }: { page: ListPage<unknown>; what: string }) {
  if (page.total_kind === "lower_bound") {
    return (
      <p className="computed" role="note">
        <b>At least {page.bound?.toLocaleString("en-US") ?? "?"} {what}.</b>{" "}
        {page.truncation ?? "The count stopped at a limit."} The number of pages is not shown because the list is not
        counted in full. More exist than this count says; a search or a filter gives a smaller set that can be counted.
      </p>
    );
  }
  if (page.truncation) {
    return (
      <p className="computed" role="note">
        <b>Not the whole answer.</b> {page.truncation}
      </p>
    );
  }
  return null;
}

export interface AdgListProps<T, R extends object> {
  /** The table's id: its column preferences key and, for a secondary table, its fragment prefix. */
  readonly tableId: string;
  readonly what: string;
  readonly noun: string;
  readonly caption?: string;
  readonly path: string;
  readonly itemsOf: (response: R) => readonly T[];
  /** Where the page is in the response (default `page`); a response with two lists names each one's own. */
  readonly pageOf?: (response: R) => PageInfo;
  readonly idOf: (item: T) => string;
  readonly fixed?: Readonly<Record<string, string | undefined>>;
  /** Free-text narrowing parameters the API supports (evaluate-all lists): fragment state, sent with every request. */
  readonly narrowing?: readonly NarrowingSpec[];
  readonly filters?: readonly ListFilter<T>[];
  readonly columns: readonly ListColumn<T>[];
  /** The list's default order as one of its API keys ("-last_raised_at"). */
  readonly defaultSort: string;
  readonly defaultSortLabel?: string;
  readonly searchable?: boolean;
  readonly searchPlaceholder?: string;
  /** What the search matches, said under the toolbar (`substringHelp`). */
  readonly searchHelp?: string;
  /** "" for the page's own list, "<tableId>." for a second list on a page. */
  readonly urlPrefix?: string;
  /** The shortest search the list's API accepts (default 2; the principal directory takes 1). */
  readonly minSearch?: number;
  /** Request keys whose value is a comma-separated set, sent as repeated parameters. */
  readonly multi?: readonly string[];
  /** Shown above the results from the first page read. */
  readonly note?: (response: R) => React.ReactNode;
  /** A row that opens in place to show its detail (Changes). */
  readonly expansion?: { readonly label: (item: T) => string; readonly render: (item: T) => React.ReactNode };
}

// Stable defaults: a new array every render would change `fetchPage`, and the list would read again.
const NO_NARROWING: readonly NarrowingSpec[] = [];
const NO_MULTI: readonly string[] = [];

export function AdgList<T, R extends object>(props: AdgListProps<T, R>) {
  const { path, itemsOf, pageOf, multi = NO_MULTI, note, what, minSearch = MIN_SEARCH, searchHelp, narrowing = NO_NARROWING } = props;
  const narrow = useNarrowing(narrowing);
  const narrowKey = JSON.stringify(narrow.values);
  // Narrowing is a filter: it joins the list's fixed parameters, so every request carries it (sorted and paged ones too).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const fixed = useMemo(() => ({ ...props.fixed, ...narrow.values }), [props.fixed, narrowKey]);
  const fetchPage = useCallback(
    (query: Readonly<Record<string, string>>, cursor: string | null, limit: number) => {
      if (query.q !== undefined && query.q.length < minSearch) return Promise.reject(new ShortSearchError(minSearch));
      const wire: Record<string, string | readonly string[]> = {};
      for (const [name, value] of Object.entries(query)) wire[name] = multi.includes(name) ? value.split(",") : value;
      return fetchListPage<T, R>(path, wire as Query, cursor, limit, itemsOf, pageOf);
    },
    [path, itemsOf, pageOf, multi, minSearch],
  );
  const table = useMemo(() => ({ prefsKey: prefsKey("adg", props.tableId), columns: props.columns }), [props.tableId, props.columns]);
  const renderNote = useCallback(
    (page: ListPage<T, R>) => (
      <>
        {searchHelp ? (
          <p className="muted" data-search-help>
            {searchHelp}
          </p>
        ) : null}
        <TotalNote page={page} what={what} />
        {page.total === 0 && Object.keys(narrow.values).length > 0 ? (
          <p className="muted" role="note">
            Nothing matches the narrowing ({describeNarrowing(narrowing, narrow.values)}). An unknown value gives an empty list, not an error.
          </p>
        ) : null}
        {note?.(page.response)}
      </>
    ),
    [note, what, searchHelp, narrow.values, narrowing],
  );
  const renderError = useCallback((error: unknown) => <ListError error={error} what={what} />, [what]);
  const renderLoading = useCallback(
    () => (
      <p className="muted" role="status">
        Loading {what}…
      </p>
    ),
    [what],
  );
  // A legacy query link (?severity=, ?trail=, ...) is translated once into the fragment, before the list first reads
  // the address, so it makes one request, not two. What could not be carried is named ("Link corrected").
  const [dropped, setDropped] = useState<readonly string[] | null>(null);
  useLayoutEffect(() => {
    // The address is an external system the list reads once, before its first request: translating it cannot be
    // derived during render (it rewrites the address), and the list must not read it earlier.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDropped(props.urlPrefix === undefined || props.urlPrefix === "" ? (applyLegacyLink() ?? []) : []);
  }, [props.urlPrefix]);
  if (dropped === null) return renderLoading();
  return (
    <>
      {dropped.length > 0 ? (
        <div className="dt">
          <div className="notice" role="status">
            <b>Link corrected.</b> <span>Ignored {dropped.join(", ")}: this link used an older form that cannot carry it.</span>
          </div>
        </div>
      ) : null}
      {narrowing.length > 0 ? <NarrowingPanel specs={narrowing} values={narrow.values} apply={narrow.apply} what={what} /> : null}
      <AdgListView {...props} fixed={fixed} renderNote={renderNote} renderError={renderError} renderLoading={renderLoading} fetchPage={fetchPage} table={table} />
    </>
  );
}

function AdgListView<T, R extends object>(
  props: AdgListProps<T, R> & {
    renderNote: (page: ListPage<T, R>) => React.ReactNode;
    renderError: (error: unknown) => React.ReactNode;
    renderLoading: () => React.ReactNode;
    fetchPage: (query: Readonly<Record<string, string>>, cursor: string | null, limit: number) => Promise<ListPage<T, R>>;
    table: { prefsKey: string; columns: readonly ListColumn<T>[] };
  },
) {
  const { fetchPage, table, renderNote, renderError, renderLoading } = props;
  return (
    <ListView<T, ListPage<T, R>>
      what={props.what}
      noun={props.noun}
      caption={props.caption}
      fetch={fetchPage}
      fixed={props.fixed}
      filters={props.filters}
      serverSortKeys
      defaultSort={props.defaultSort}
      defaultSortLabel={props.defaultSortLabel}
      searchable={props.searchable ?? false}
      searchPlaceholder={props.searchPlaceholder}
      urlPrefix={props.urlPrefix ?? ""}
      idOf={props.idOf}
      table={table}
      refusalOf={refusalOf}
      expansion={props.expansion}
      renderNote={renderNote}
      renderLoading={renderLoading}
      renderError={renderError}
    />
  );
}
