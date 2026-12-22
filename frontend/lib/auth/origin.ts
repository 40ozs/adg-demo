/**
 * Same-origin check for the route handlers that sign in, sign out or write (B12 T10).
 *
 * The session cookie is `SameSite=Lax`, which keeps it off cross-site POSTs but not off a
 * cross-site form that signs a visitor in (login CSRF). Server Actions get Next.js's own Origin
 * check; JSON route handlers get none, so each writing handler calls this first.
 *
 * The rule AO and CSW use: `Origin`, when sent, must be this app's configured origin
 * (`ADG_WEB_URL`, never the request's Host header, which a proxy or attacker sets), and
 * `Sec-Fetch-Site`, when sent, must be `same-origin` or `none`. A request carrying neither
 * header is not from a browser form and passes; the API still checks its token.
 */

import type { NextResponse } from "next/server";

import { refusal } from "@/lib/api/relay";
import { resolveAppUrl } from "@/lib/config";

export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== new URL(resolveAppUrl()).origin) {
    return false;
  }
  const site = request.headers.get("sec-fetch-site");
  return site === null || site === "same-origin" || site === "none";
}

/** The 403 a writing handler returns before reading anything else from a cross-site request. */
export function crossSiteRefusal(requestId: string): NextResponse {
  return refusal(
    403,
    "forbidden",
    "Refused: this request did not come from this application's own pages.",
    requestId,
  );
}

/** Written by the hosting edge (`cloudflare/routing.ts`) and checked by the API (B12F). */
export const CLIENT_IP_HEADER = "x-adg-client-ip";
export const EDGE_SECRET_HEADER = "x-adg-edge-secret";

/**
 * The edge's client-identity headers on an incoming request, to pass on to the API's sign-in
 * (B12F). Relayed as received: the API trusts the address only when the edge secret matches
 * its own, so a visitor who sends these gains nothing. Never sent to the browser.
 */
export function edgeIdentityHeaders(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of [CLIENT_IP_HEADER, EDGE_SECRET_HEADER]) {
    const value = request.headers.get(name);
    if (value !== null) {
      headers[name] = value;
    }
  }
  return headers;
}
