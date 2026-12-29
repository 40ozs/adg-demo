/**
 * A stub of the browser's `fetch` for the client lists: they read through `/api/adg/<path>`, so a test answers by
 * path and sees every request the list made (its sort, filters, search, cursor and limit).
 */
import { vi } from "vitest";

export interface Answer {
  readonly status?: number;
  readonly body: unknown;
}

export interface Recorded {
  readonly path: string;
  readonly params: URLSearchParams;
  readonly url: URL;
}

/** `handler` gets the proxied API path (without `/api/adg`) and its query; it returns the body, or `{status, body}`. */
export function mockApi(handler: (call: Recorded) => unknown): { calls: Recorded[]; last: () => Recorded } {
  const calls: Recorded[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://adg.test");
      const call: Recorded = { path: decodeURIComponent(url.pathname.replace(/^\/api\/adg/, "")), params: url.searchParams, url };
      calls.push(call);
      const answer = handler(call) as Answer | undefined;
      const wrapped = answer !== undefined && typeof answer === "object" && "body" in answer && ("status" in answer || Object.keys(answer).length === 1);
      const status = wrapped ? (answer.status ?? 200) : 200;
      const body = wrapped ? answer.body : answer;
      return Promise.resolve(
        new Response(JSON.stringify(body ?? {}), { status, headers: { "Content-Type": "application/json", "X-Request-ID": "req-test" } }),
      );
    }),
  );
  return { calls, last: () => calls[calls.length - 1] as Recorded };
}

/** A server page of `items` under the shape every ADG list answers (`page` beside the rows). */
export function pageOf<T>(items: readonly T[], page: Partial<{ total: number | null; total_kind: string; truncation: string | null; next_cursor: string | null }> = {}) {
  return {
    items,
    page: {
      limit: 25,
      has_more: (page.next_cursor ?? null) !== null,
      next_cursor: null,
      total: items.length,
      total_kind: "exact",
      truncation: null,
      ...page,
    },
  };
}

export const envelope = (code: string, status: number, details: unknown[] = [], message = "refused") => ({
  status,
  body: { detail: message, error: { code, message, request_id: "req-test", details } },
});
