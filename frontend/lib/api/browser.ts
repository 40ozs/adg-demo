/**
 * Reading a list from the browser, through this application's own GET-only proxy (`/api/adg/<path>`).
 *
 * The proxy attaches the session's token on the server; the browser never holds one. Everything that reaches the API
 * through here is a plain GET of a path the proxy allows (`lib/api/proxy.ts`). A key that is part of a path is
 * encoded segment by segment with `segment()`, so a UNC key (`\\fs01\finance`) travels as `%5C%5Cfs01%5Cfinance`.
 *
 * A failure is thrown as an `ApiRequestError` carrying the envelope's status, code and value-free details, so a list
 * can tell a refused sort or a stale cursor from an outage (D-ADG-1, PLAN 1).
 */

import type { PageInfo } from "@/lib/contracts";

export interface ErrorDetail {
  readonly field?: string;
  readonly issue?: string;
  readonly allowed_keys?: readonly string[];
  readonly narrowing?: readonly string[];
  readonly [key: string]: unknown;
}

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly details: readonly ErrorDetail[],
    readonly requestId: string | null,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

/** One path segment, encoded the way the proxy and the API expect (a key is data, never a separator). */
export const segment = (key: string): string => encodeURIComponent(key);

export type Query = Readonly<Record<string, string | readonly string[] | undefined>>;

function queryString(query: Query): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    for (const v of typeof value === "string" ? [value] : value) params.append(name, v);
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

export async function browserGet<T>(path: string, query: Query = {}, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/adg${path}${queryString(query)}`, {
    headers: { Accept: "application/json" },
    ...(signal ? { signal } : {}),
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (response.ok) return body as T;
  const envelope = (body as { error?: { code?: string; message?: string; details?: ErrorDetail[]; request_id?: string }; detail?: unknown } | null) ?? {};
  throw new ApiRequestError(
    response.status,
    envelope.error?.code ?? null,
    envelope.error?.message ?? (typeof envelope.detail === "string" ? envelope.detail : `HTTP ${String(response.status)}`),
    envelope.error?.details ?? [],
    envelope.error?.request_id ?? response.headers.get("X-Request-ID"),
  );
}

/** A page of a server list, as the shared list reads it (`PageLike`), keeping what the total means. */
export interface ListPage<T, R = unknown> {
  readonly items: readonly T[];
  /** The exact total, else null: a lower bound is never a total (D-ADG-4). */
  readonly total: number | null;
  readonly next_cursor: string | null;
  /** What `total` is on the wire: exact, lower_bound or none. */
  readonly total_kind: "exact" | "lower_bound" | "none";
  /** The count behind a lower bound ("at least N"). */
  readonly bound: number | null;
  /** Why a lower bound or a cut-off, in the server's words (null when there is none). */
  readonly truncation: string | null;
  /** The whole response, for what the list shows around the table. */
  readonly response: R;
}

/** Read one page of a list: `itemsOf` picks the rows out of the response (`items`, `entries`, `simulations`, ...). */
export async function fetchListPage<T, R extends object>(
  path: string,
  query: Query,
  cursor: string | null,
  limit: number,
  itemsOf: (response: R) => readonly T[],
  /** Where the page is in the response: `page` unless the list is one of several in a response (`events_page`, `errors_page`). */
  pageOf: (response: R) => PageInfo = (response) => (response as { page: PageInfo }).page,
): Promise<ListPage<T, R>> {
  const response = await browserGet<R>(path, { ...query, limit: String(limit), ...(cursor ? { cursor } : {}) });
  const page = pageOf(response);
  const kind = page.total_kind ?? (page.total === null || page.total === undefined ? "none" : "exact");
  return {
    items: itemsOf(response),
    total: kind === "exact" ? (page.total ?? null) : null,
    next_cursor: page.next_cursor,
    total_kind: kind,
    bound: kind === "lower_bound" ? (page.total ?? null) : null,
    truncation: page.truncation ?? null,
    response,
  };
}
