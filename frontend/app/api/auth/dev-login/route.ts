/**
 * DEVELOPMENT ONLY: exchange an account name for a session.
 *
 * This route holds no authority of its own. It asks the API to issue a development token
 * and stores it in the httpOnly session cookie. It first reads /auth/config and refuses (403)
 * unless the API reports development sign-in AND names its environment "development"; an
 * identity-provider deployment is refused there too. Otherwise whatever the API answers
 * (404 where it has no such endpoint) is what this route returns.
 * There is no path here that produces a session the backend would not have produced.
 *
 * Switching accounts ends the previous development token on the API (B12, E24), as signing
 * out does, so the session this cookie replaces cannot be replayed.
 */

import { NextResponse } from "next/server";

import { developmentLogin, developmentLogout, fetchAuthConfig } from "@/lib/api/adg";
import { REQUEST_ID_HEADER, adoptable, refusal, relayFailure, requestIdFor } from "@/lib/api/relay";
import { currentSession } from "@/lib/auth/current";
import { developmentSignInAvailable } from "@/lib/auth/development";
import { crossSiteRefusal, edgeIdentityHeaders, isSameOrigin } from "@/lib/auth/origin";
import { SESSION_COOKIE, SESSION_COOKIE_OPTIONS, SIGNED_OUT_COOKIE, cookieMaxAge, encodeSession } from "@/lib/auth/session";
import { secureCookiesEnabled } from "@/lib/config";

export async function POST(request: Request): Promise<NextResponse> {
  const requestId = requestIdFor(request);
  if (!isSameOrigin(request)) {
    return crossSiteRefusal(requestId);
  }
  let username: unknown;
  try {
    username = ((await request.json()) as { username?: unknown }).username;
  } catch {
    return refusal(400, "validation_failed", "Send a JSON body with a username.", requestId);
  }

  if (typeof username !== "string" || username.trim() === "") {
    return refusal(400, "validation_failed", "Choose an account to sign in as.", requestId);
  }

  // The same rule the API starts under, checked here first: a deployment that does not name itself "development" gets
  // no session from this route whatever the API would answer.
  const config = await fetchAuthConfig({ headers: { [REQUEST_ID_HEADER]: requestId } });
  if (!config.ok) {
    return relayFailure(config.failure, requestId);
  }
  if (!developmentSignInAvailable(config.data)) {
    return refusal(403, "forbidden", "Development sign-in is not offered on this deployment.", requestId);
  }

  const result = await developmentLogin(username.trim(), {
    ...edgeIdentityHeaders(request),
    [REQUEST_ID_HEADER]: requestId,
  });
  if (!result.ok) {
    return relayFailure(result.failure, requestId);
  }

  const previous = await currentSession();
  if (previous?.mode === "development") {
    await developmentLogout(previous.accessToken, { [REQUEST_ID_HEADER]: requestId });
  }

  const response = NextResponse.json(
    { principal: result.data.principal },
    { headers: { [REQUEST_ID_HEADER]: adoptable(result.requestId) ? result.requestId : requestId } },
  );
  response.cookies.set({
    name: SESSION_COOKIE,
    value: encodeSession({
      accessToken: result.data.access_token,
      expiresAt: result.data.expires_at,
      mode: "development",
    }),
    ...SESSION_COOKIE_OPTIONS,
    secure: secureCookiesEnabled(),
    // Matched to the token's own life. A cookie that outlives its token produces a UI that
    // looks signed in and fails every request.
    maxAge: cookieMaxAge(result.data.expires_at),
  });
  // Signing in is choosing to be in: the sign-out marker no longer applies.
  response.cookies.set({ name: SIGNED_OUT_COOKIE, value: "", ...SESSION_COOKIE_OPTIONS, secure: secureCookiesEnabled(), maxAge: 0 });
  return response;
}
