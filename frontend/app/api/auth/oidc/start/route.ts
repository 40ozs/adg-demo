/**
 * Begin the OIDC authorization-code flow.
 *
 * The state and PKCE verifier are stored in short-lived httpOnly cookies and compared in
 * the callback. They are httpOnly because a script that can read the verifier can complete
 * the exchange, and `sameSite: lax` because the browser arrives back from the provider on a
 * cross-site GET — `strict` would drop both cookies at exactly the moment they are needed.
 *
 * Never reachable in development mode: the API reports `development` and this route refuses
 * rather than building a request against endpoints nobody configured.
 */

import { NextResponse } from "next/server";

import { fetchAuthConfig } from "@/lib/api/adg";
import { REQUEST_ID_HEADER, refusal, requestIdFor } from "@/lib/api/relay";
import {
  OIDC_STATE_COOKIE,
  OIDC_VERIFIER_COOKIE,
  buildAuthorizationRequest,
} from "@/lib/auth/oidc";
import { resolveRedirectUri, resolveRequestScopes, secureCookiesEnabled } from "@/lib/config";

/** Five minutes is longer than any honest sign-in and shorter than any useful replay. */
const HANDSHAKE_SECONDS = 300;

export async function GET(incoming: Request): Promise<NextResponse> {
  const requestId = requestIdFor(incoming);
  const config = await fetchAuthConfig();
  if (!config.ok) {
    // Review n4: a client timeout is 504 here as everywhere else in this tier.
    const timedOut = config.failure.kind === "timeout";
    return refusal(
      timedOut ? 504 : 502,
      timedOut ? "upstream_timeout" : "upstream_unreachable",
      `Could not read the authentication configuration: ${config.failure.message}`,
      requestId,
    );
  }

  if (config.data.mode !== "oidc") {
    return refusal(
      409,
      "conflict",
      "This deployment uses development authentication. Choose a persona in the header; there is no " +
        "identity provider to redirect to.",
      requestId,
    );
  }

  const { authorization_endpoint: endpoint, client_id: clientId } = config.data;
  if (!endpoint || !clientId) {
    return refusal(
      500,
      "internal_error",
      "The API is in OIDC mode but publishes no authorization endpoint or client id. " +
        "Set ADG_OIDC_AUTHORIZATION_ENDPOINT and ADG_OIDC_CLIENT_ID on the API.",
      requestId,
    );
  }

  const request = buildAuthorizationRequest({
    authorizationEndpoint: endpoint,
    clientId,
    redirectUri: resolveRedirectUri(),
    scopes: config.data.scopes,
    audience: config.data.issuer ? clientId : null,
    requestScopes: resolveRequestScopes(),
  });

  const response = NextResponse.redirect(request.url);
  // B19 (D-29): the redirect carries this request's id, like every other answer here (C6).
  response.headers.set(REQUEST_ID_HEADER, requestId);
  const options = {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: secureCookiesEnabled(),
    maxAge: HANDSHAKE_SECONDS,
  } as const;
  response.cookies.set({ name: OIDC_STATE_COOKIE, value: request.state, ...options });
  response.cookies.set({ name: OIDC_VERIFIER_COOKIE, value: request.codeVerifier, ...options });
  return response;
}
