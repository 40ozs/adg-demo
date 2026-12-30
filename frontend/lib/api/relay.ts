/**
 * What this web tier sends back when it is not simply returning data (B17, C5/C6).
 *
 * Every 4xx/5xx a route handler here returns is the shared error envelope
 * (`{detail, error: {code, message, request_id}}`, ADG's `detail` kept beside it, E10), and
 * every response carries `X-Request-ID`. An upstream answer that already is an envelope is
 * passed through byte for byte with its status and its own id, so the id the API logged is
 * the id the browser sees. Only failures that started here get an id of their own: a
 * validated inbound one, else a minted one.
 */

import "server-only";

import { randomUUID } from "node:crypto";

import { NextResponse } from "next/server";

import type { ApiFailure } from "@/lib/api/client";
import { API_ERROR_CODES, type ErrorCode } from "@/lib/contracts";

export const REQUEST_ID_HEADER = "X-Request-ID";
/** C6: the only ids adopted from a caller. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether an id from outside this tier (a caller's, or the API's) may be echoed (C6). */
export function adoptable(id: string | null | undefined): id is string {
  return typeof id === "string" && REQUEST_ID_PATTERN.test(id);
}

/** A validated inbound `X-Request-ID`, else a new one. */
export function requestIdFor(request: Request | null): string {
  const inbound = request?.headers.get(REQUEST_ID_HEADER) ?? null;
  return adoptable(inbound) ? inbound : randomUUID().replaceAll("-", "");
}

/** Safe operator text per code this tier emits itself (C5: never echoed input). */
const MESSAGES: Record<ErrorCode, string> = {
  validation_failed: "The request is not valid; detail says what to correct.",
  invalid_cursor: "The cursor is not one this endpoint issued. Repeat the request without it.",
  invalid_sort: "The sort is not one this list offers; detail names the keys it does.",
  sort_not_available:
    "This list cannot be completely ordered by that key here; the previous order stands.",
  demo_only: "This operation is not available in the demo environment.",
  query_timeout:
    "The request took too long and was stopped. A change it asked for may or may not " +
    "have been made: read it again before retrying.",
  unauthenticated: "Authentication is required.",
  forbidden: "The caller is not permitted to do this.",
  not_found: "The requested resource was not found.",
  method_not_allowed: "This method is not allowed on this path.",
  conflict: "The request conflicts with the current state.",
  not_implemented: "ADG does not perform this operation.",
  service_unavailable: "A dependency this request needs is unavailable.",
  internal_error: "An internal error occurred.",
  upstream_timeout: "The ADG API did not answer in time.",
  upstream_unreachable: "The ADG API could not be reached.",
};

const UNREADABLE = "The ADG API returned a response this application could not read.";

/** The API's own status-to-code table (`backend/app/api/errors.py`), for bodies it did not wrap. */
export function codeForStatus(status: number): ErrorCode {
  const known: Record<number, ErrorCode> = {
    400: "validation_failed",
    401: "unauthenticated",
    403: "forbidden",
    404: "not_found",
    405: "method_not_allowed",
    409: "conflict",
    422: "validation_failed",
    501: "not_implemented",
    503: "service_unavailable",
  };
  return known[status] ?? (status >= 500 ? "internal_error" : "validation_failed");
}

/** A failure that started in this tier. */
export function refusal(
  status: number,
  code: ErrorCode,
  detail: unknown,
  requestId: string,
): NextResponse {
  return NextResponse.json(
    {
      detail,
      error: { code, message: MESSAGES[code], request_id: requestId },
    },
    { status, headers: { [REQUEST_ID_HEADER]: requestId } },
  );
}

/** An upstream failure: its envelope as it came, or one built around what it said. */
export function relayFailure(failure: ApiFailure, requestId: string): NextResponse {
  const response = relayFailureBody(failure, requestId);
  // The demo sign-in limit says when to try again; a relay keeps that, and nothing else, from the upstream headers.
  if (failure.retryAfter !== undefined) {
    response.headers.set("Retry-After", failure.retryAfter);
  }
  return response;
}

function relayFailureBody(failure: ApiFailure, requestId: string): NextResponse {
  if (failure.status === null) {
    return failure.kind === "timeout"
      ? refusal(504, "upstream_timeout", failure.message, requestId)
      : refusal(502, "upstream_unreachable", failure.message, requestId);
  }
  if (failure.status < 400) {
    // Review m2: a 2xx this tier could not read is a bad gateway, never a 200 carrying an
    // envelope, and its text is constant (no parser message, no upstream fragment).
    return refusal(502, "upstream_unreachable", UNREADABLE, requestId);
  }
  // Review n3: an envelope whose id breaks C6 is wrapped under this tier's id, not echoed.
  if (failure.envelope !== undefined && adoptable(failure.requestId)) {
    return new NextResponse(failure.envelope, {
      status: failure.status,
      headers: { "Content-Type": "application/json", [REQUEST_ID_HEADER]: failure.requestId },
    });
  }
  // Delta review nit 3: a rewrapped envelope keeps its own code when it is one of the
  // catalogue's, so a query_timeout with a broken id is still a query_timeout.
  const code = (API_ERROR_CODES as readonly string[]).includes(failure.code ?? "")
    ? (failure.code as ErrorCode)
    : codeForStatus(failure.status);
  return refusal(failure.status, code, failure.detail ?? failure.message, requestId);
}

/** Data, with the upstream's request id when it sent one. */
export function relayData(
  data: unknown,
  requestId: string,
  init: { status?: number; upstreamId?: string } = {},
): NextResponse {
  return NextResponse.json(data, {
    status: init.status ?? 200,
    headers: { [REQUEST_ID_HEADER]: adoptable(init.upstreamId) ? init.upstreamId : requestId },
  });
}
