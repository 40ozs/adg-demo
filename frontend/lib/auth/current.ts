/**
 * Reading the current session and principal inside a server component or route handler.
 *
 * `/auth/me` is called on each render rather than trusting anything stored in the cookie.
 * The cookie holds a token, not a claim about what that token may do: a role revoked in
 * Entra has to take effect on the next page load, not when a cached capability list
 * happens to expire.
 */

import "server-only";

import { cookies } from "next/headers";
import { cache } from "react";

import { fetchPrincipal } from "@/lib/api/adg";
import type { ApiFailure } from "@/lib/api/client";
import type { Principal } from "@/lib/contracts";
import { SESSION_COOKIE, SIGNED_OUT_COOKIE, decodeSession, type Session, type SessionState } from "@/lib/auth/session";

export async function currentSessionState(): Promise<SessionState> {
  const store = await cookies();
  return decodeSession(store.get(SESSION_COOKIE)?.value);
}

export async function currentSession(): Promise<Session | null> {
  const state = await currentSessionState();
  return state.status === "active" ? state.session : null;
}

export type Viewer =
  | { status: "signed-in"; session: Session; principal: Principal }
  /** No session, and the API itself says the caller may read the demo anonymously (D-ADG-10B). */
  | { status: "anonymous"; principal: Principal }
  /** `markedSignedOut`: the visitor chose Sign out (the marker cookie), so a public demo does not sign them in again. */
  | { status: "signed-out"; reason: "no-session" | "expired" | "rejected"; detail?: string; markedSignedOut?: boolean }
  | { status: "unavailable"; failure: ApiFailure };

/**
 * Who is looking at this page.
 *
 * Three outcomes, not two. "Signed out" and "the API is down" must not be the same screen:
 * bouncing somebody to a login page because the database is unreachable sends them round a
 * loop that signing in cannot break.
 *
 * Asked once per server request: the shell, a layout and a page rendered together share one
 * `/auth/me` answer. The next request asks again.
 */
export const currentViewer = cache(async function currentViewer(): Promise<Viewer> {
  const state = await currentSessionState();
  const markedSignedOut = (await cookies()).get(SIGNED_OUT_COOKIE)?.value === "1";
  if (state.status === "absent") {
    // Ask the API who a caller with no credential is. Only the API can say "anonymous": it does
    // so on the opted-in demo release and answers 401 everywhere else, and any failure here is
    // exactly the signed-out screen this branch always returned. No token and no cookie are
    // created or stored for an anonymous visitor.
    const anonymous = await fetchPrincipal(null);
    if (anonymous.ok && anonymous.data.source === "anonymous") {
      return { status: "anonymous", principal: anonymous.data };
    }
    return { status: "signed-out", reason: "no-session", markedSignedOut };
  }
  if (state.status === "expired") {
    return { status: "signed-out", reason: "expired", markedSignedOut };
  }
  if (state.status === "malformed") {
    return { status: "signed-out", reason: "rejected", detail: state.detail, markedSignedOut };
  }

  const result = await fetchPrincipal(state.session.accessToken);
  if (result.ok) {
    return { status: "signed-in", session: state.session, principal: result.data };
  }
  if (result.failure.kind === "unauthenticated") {
    return { status: "signed-out", reason: "rejected", detail: result.failure.detail, markedSignedOut };
  }
  return { status: "unavailable", failure: result.failure };
});
