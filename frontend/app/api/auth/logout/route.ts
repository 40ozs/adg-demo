/**
 * End the session.
 *
 * A development session's token is revoked on the API first (B12, E24), so a copy of it stops
 * working too; that call is best effort and the cookie is cleared whatever it answers. An OIDC
 * access token stays valid at the identity provider until it expires: ADG cannot revoke a
 * tenant's token and does not pretend to. Signing out of the tenant itself is the provider's
 * own end-session endpoint, which a deployment can link from here once it is configured.
 */

import { NextResponse } from "next/server";

import { REQUEST_ID_HEADER, requestIdFor } from "@/lib/api/relay";

import { developmentLogout } from "@/lib/api/adg";
import { currentSession } from "@/lib/auth/current";
import { crossSiteRefusal, isSameOrigin } from "@/lib/auth/origin";
import { SESSION_COOKIE, SESSION_COOKIE_OPTIONS, SIGNED_OUT_COOKIE } from "@/lib/auth/session";
import { secureCookiesEnabled } from "@/lib/config";

export async function POST(request: Request): Promise<NextResponse> {
  const requestId = requestIdFor(request);
  if (!isSameOrigin(request)) {
    return crossSiteRefusal(requestId);
  }
  const session = await currentSession();
  if (session?.mode === "development") {
    await developmentLogout(session.accessToken, { [REQUEST_ID_HEADER]: requestId });
  }

  const response = NextResponse.json({ signedOut: true }, { headers: { [REQUEST_ID_HEADER]: requestId } });
  response.cookies.set({
    name: SESSION_COOKIE,
    value: "",
    ...SESSION_COOKIE_OPTIONS,
    secure: secureCookiesEnabled(),
    maxAge: 0,
  });
  // A public demo signs a visitor in by itself; this marker (a session cookie) says this one chose to leave.
  response.cookies.set({ name: SIGNED_OUT_COOKIE, value: "1", ...SESSION_COOKIE_OPTIONS, secure: secureCookiesEnabled() });
  return response;
}
