/**
 * The typed client for the ADG API. Server-side only.
 *
 * Two rules shape this module.
 *
 * **A call either returns data or returns a described failure.** There is no third case and
 * nothing throws past the caller. A page that renders a blank table because a fetch threw
 * and something upstream swallowed it is precisely how an auditor concludes a share has no
 * risky permissions.
 *
 * **Failures are classified, not stringified.** "You are not signed in", "you may not see
 * this", "the API is down" and "nothing is there" lead to four different screens, so the
 * classification happens once, here, and the views branch on a tagged union.
 */

import "server-only";

import { resolveServerApiUrl } from "@/lib/config";

/**
 * Why a request did not produce data.
 *
 * `timeout` is the request outliving its own deadline, and is kept apart from `unreachable`
 * on purpose (ADG-DEMO-03): an API that answered nothing in time for a question too large to
 * answer interactively is not an API that is down, and rendering the one as the other sends a
 * reader looking for an outage that is not there.
 */
export type FailureKind =
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "invalid_request"
  | "timeout"
  | "unreachable"
  | "server_error";

export interface ApiFailure {
  kind: FailureKind;
  status: number | null;
  /** Written for the person looking at the screen. */
  message: string;
  /** The API's own detail, when it sent one worth showing.  */
  detail?: string;
  /** The envelope's `error.code` (C5), when the API sent an envelope. */
  code?: string;
  /** The request id the API answered with (C6): the envelope's, else its header. */
  requestId?: string;
  /** The API's envelope as it was sent, for a relay to pass through unchanged. */
  envelope?: string;
  /** `Retry-After` in whole seconds, when the API sent one (a 429 from the demo sign-in limit). */
  retryAfter?: string;
}

export type ApiResult<T> =
  | {
      ok: true;
      data: T;
      requestId?: string;
      /** The response's `Date` header: the API's own clock, the only "now" a live deployment can name. */
      date?: string;
    }
  | { ok: false; failure: ApiFailure };

export interface RequestOptions {
  /** The session's access token, or null for an unauthenticated call such as /auth/config. */
  token?: string | null;
  method?: string;
  body?: unknown;
  /**
   * Query parameters. An array value is sent as a **repeated** parameter, which is how the
   * API spells a filter that may be given more than once (`?kind=smb_ace&kind=ntfs_ace`).
   * Joining them with commas would send one value the API would reject as an unknown enum
   * member, and the failure would look like a filter that simply matched nothing.
   */
  query?: Record<string, string | number | undefined | null | readonly string[]>;
  /** Milliseconds. A hung API must not hang the page. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Extra request headers (B12F: the edge's client identity on a sign-in). */
  headers?: Record<string, string>;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<ApiResult<T>> {
  const base = resolveServerApiUrl();
  const url = new URL(`${base}${path}`);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== "") {
          url.searchParams.append(key, item);
        }
      }
      continue;
    }
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const headers: Record<string, string> = { ...options.headers, Accept: "application/json" };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      // Permission data is never cached: a stale answer about who can reach payroll is
      // worse than a slow one.
      cache: "no-store",
      signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    if (isTimeout(error)) {
      const limit = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      return {
        ok: false,
        failure: {
          kind: "timeout",
          status: null,
          message: `The ADG API did not answer within ${limit / 1000} seconds.`,
          detail: error instanceof Error ? error.message : String(error),
        },
      };
    }
    return {
      ok: false,
      failure: {
        kind: "unreachable",
        status: null,
        // No address in the words: they reach a signed-out visitor, and the deployment's internal origin is not theirs to read.
        message: "The ADG API did not respond.",
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }

  if (response.ok) {
    try {
      const requestId = response.headers.get("X-Request-ID") ?? undefined;
      const date = response.headers.get("Date") ?? undefined;
      return {
        ok: true,
        data: (await response.json()) as T,
        requestId,
        ...(date === undefined ? {} : { date }),
      };
    } catch (error) {
      return {
        ok: false,
        failure: {
          kind: "server_error",
          status: response.status,
          message: "The ADG API returned a response this application could not read.",
          detail: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  return { ok: false, failure: await describeFailure(response) };
}

/** Whether a fetch rejected because its own deadline (`AbortSignal.timeout`) passed. */
function isTimeout(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name: unknown }).name === "TimeoutError"
  );
}

async function describeFailure(response: Response): Promise<ApiFailure> {
  const { detail, code, requestId, envelope } = await readBody(response);
  const retryAfter = response.headers.get("Retry-After") ?? "";
  const failure = (kind: FailureKind, message: string): ApiFailure => ({
    kind,
    status: response.status,
    message,
    detail,
    ...(code === undefined ? {} : { code }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(envelope === undefined ? {} : { envelope }),
    ...(/^[0-9]{1,6}$/.test(retryAfter) ? { retryAfter } : {}),
  });

  switch (response.status) {
    case 401:
      return failure("unauthenticated", "Your session has ended. Sign in again to continue.");
    case 403:
      // The API's own message names the missing capability and the roles held, which is
      // exactly what the person needs to forward to an administrator.
      return failure("forbidden", detail ?? "Your account does not have access to this.");
    case 404:
      return failure("not_found", "ADG holds nothing under that identifier.");
    case 422:
      return failure("invalid_request", detail ?? "That request could not be understood.");
    case 503:
      // C18: the API's own deadline stopped the request. Not an outage: the same request may
      // answer later, and a write it carried may or may not have been made.
      return code === "query_timeout"
        ? failure("timeout", "The ADG API stopped this request because it took too long.")
        : failure("unreachable", "The ADG API is running but cannot reach its database.");
    default:
      return failure(
        response.status >= 500 ? "server_error" : "invalid_request",
        `The ADG API returned ${response.status}.`,
      );
  }
}

interface FailureBody {
  detail?: string;
  code?: string;
  requestId?: string;
  envelope?: string;
}

/** Everything an error body says: its detail, and its envelope (C5) when it is one. */
async function readBody(response: Response): Promise<FailureBody> {
  const header = response.headers.get("X-Request-ID") ?? undefined;
  let text: string;
  let body: unknown;
  try {
    text = await response.text();
    body = JSON.parse(text);
  } catch {
    return { requestId: header };
  }
  const error = typeof body === "object" && body !== null && "error" in body
    ? (body as { error: unknown }).error
    : undefined;
  const isEnvelope =
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string" &&
    typeof (error as { message?: unknown }).message === "string" &&
    typeof (error as { request_id?: unknown }).request_id === "string";
  if (!isEnvelope) {
    return { detail: readDetail(body), requestId: header };
  }
  const { code, request_id: requestId } = error as { code: string; request_id: string };
  return { detail: readDetail(body), code, requestId, envelope: text };
}

/**
 * The `detail` from an error body, whatever shape it took.
 *
 * FastAPI sends a string for an `HTTPException`, an object for a domain validation error,
 * and a list for a request-validation error. All three are rendered rather than dropped:
 * these messages are written for the operator and are the most useful thing on the screen.
 */
function readDetail(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("detail" in body)) {
    return undefined;
  }

  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") {
    return detail;
  }
  if (Array.isArray(detail)) {
    return detail
      .map((item) =>
        typeof item === "object" && item !== null && "msg" in item
          ? String((item as { msg: unknown }).msg)
          : JSON.stringify(item),
      )
      .join("; ");
  }
  if (typeof detail === "object" && detail !== null && "message" in detail) {
    return String((detail as { message: unknown }).message);
  }
  return JSON.stringify(detail);
}
