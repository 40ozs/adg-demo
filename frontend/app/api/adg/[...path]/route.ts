/**
 * The backend-for-frontend proxy.
 *
 * Browser code calls `/api/adg/<path>` on this origin; this handler attaches the session's
 * access token and forwards to the ADG API. The token therefore never exists in the browser,
 * and the browser never needs a cross-origin request — so no CORS, and no token for an
 * injected script to steal.
 *
 * It is a proxy, not a gateway. It adds authentication and nothing else: it makes no
 * authorization decision, rewrites no response, and hides no status code. The API's 403 is
 * forwarded as a 403 with its own message, because that message names the capability the
 * account is missing.
 *
 * Errors (B17, C5/C6): the API's own envelope is passed through byte for byte with its status
 * and its `X-Request-ID`; the inbound id, when valid, is forwarded so both ends log one id;
 * a failure that starts here (an unproxied path, no session, an API that timed out or never
 * answered) is an envelope with an id of its own. Repeated query values survive
 * (`?severity=high&severity=critical`), because they are how the API spells "any of".
 *
 * Path rules (`lib/api/proxy.ts`): percent-encoded segments, UNC backslashes included, travel (each segment is
 * encoded again on the way out); a malformed escape, a dot or empty segment, a separator inside a segment, or a
 * path outside the allow-list is refused (400 or 404) before the session is read. Only the session's token is
 * forwarded: nothing the browser sent (its cookie, an Authorization header) is passed on.
 *
 * Only GET is proxied. Every write in ADG today is collector ingestion, which authenticates
 * with a collector key from a Windows host and has no business coming through a browser
 * session; forwarding POST here would make the browser a route into ingestion that the
 * threat model does not include.
 */

import type { NextResponse } from "next/server";

import { apiRequest } from "@/lib/api/client";
import { malformedEncoding, proxyTarget } from "@/lib/api/proxy";
import { REQUEST_ID_HEADER, refusal, relayData, relayFailure, requestIdFor } from "@/lib/api/relay";
import { currentSession } from "@/lib/auth/current";

export async function GET(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<NextResponse> {
  const requestId = requestIdFor(request);
  const { path } = await context.params;
  if (malformedEncoding(new URL(request.url).pathname)) {
    return refusal(400, "validation_failed", "The path has a malformed percent-encoding.", requestId);
  }
  const joined = proxyTarget(path);

  if (joined === null) {
    return refusal(
      404,
      "not_found",
      `This application does not proxy /${path.join("/")}.`,
      requestId,
    );
  }

  const session = await currentSession();
  if (session === null) {
    return refusal(
      401,
      "unauthenticated",
      "Your session has ended. Sign in again to continue.",
      requestId,
    );
  }

  const search = new URL(request.url).searchParams;
  // fromEntries, not assignment: `query["__proto__"] = ...` would set a prototype and drop the parameter.
  const query: Record<string, readonly string[]> = Object.fromEntries(
    [...new Set(search.keys())].map((key) => [key, search.getAll(key)]),
  );
  const result = await apiRequest<unknown>(`/${joined}`, {
    token: session.accessToken,
    query,
    headers: { [REQUEST_ID_HEADER]: requestId },
  });

  if (result.ok) {
    return relayData(result.data, requestId, { upstreamId: result.requestId });
  }
  return relayFailure(result.failure, requestId);
}
