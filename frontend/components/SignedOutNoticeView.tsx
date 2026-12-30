"use client";

import type { JSX } from "react";
import Link from "next/link";

import { VisitorEntry } from "@/app/login/LoginForm";
import { useDemoEntry } from "@/components/DemoEntry";
import { useSignInMode, useVisitorAccount } from "@/components/SignInMode";
import { API_DOWN_SENTENCE } from "@/lib/auth/accounts";

/** Exactly what the notice renders (the server wrapper in `SignedOutNotice.tsx` picks these out of the viewer). */
export type NoticeFacts =
  | { kind: "unavailable"; message: string; detail: string | null }
  | { kind: "signed-out"; expired: boolean; detail: string | null };

/**
 * What a page shows when there is nobody to show it to.
 *
 * "Signed out" and "the API is unavailable" are deliberately different screens. Sending
 * somebody to a login page because the database is unreachable puts them in a loop that
 * signing in cannot break, and they will try it several times before concluding the product
 * is broken rather than the deployment.
 *
 * Signed out, the page keeps the shell (sidebar and header) and says where to sign in: in the header, in CSW's wording.
 * There is no separate sign-in screen and no second Sign in button here.
 */
export function SignedOutNoticeView({ facts, noun = "this page" }: { facts: NoticeFacts; noun?: string }): JSX.Element {
  const mode = useSignInMode();
  const visitor = useVisitorAccount();
  const opening = useDemoEntry()?.phase === "opening";
  if (facts.kind === "unavailable") {
    return (
      <div className="banner banner-error" role="alert">
        <h2>ADG cannot reach its API</h2>
        <p>{facts.message}</p>
        {facts.detail && <p className="muted">{facts.detail}</p>}
        <p className="muted">
          This is not a sign-in problem. Check the API and its database, then reload.{" "}
          <Link href="/status">System status</Link>
        </p>
      </div>
    );
  }

  if (mode === "unavailable") {
    return (
      <div className="banner banner-error" role="alert">
        <h2>ADG cannot reach its API</h2>
        <p>{API_DOWN_SENTENCE}</p>
        <p className="muted">
          This is not a sign-in problem. Check the API and its database, then reload.{" "}
          <Link href="/status">System status</Link>
        </p>
      </div>
    );
  }

  // While the demo opens by itself the page says so, never "Sign in to view ...".
  const headline = opening ? `Opening ${noun}…` : facts.expired ? "Your session has expired" : `Sign in to view ${noun}`;

  return (
    <div className="card signed-out" role="status">
      <h2>{headline}</h2>
      {visitor !== null ? (
        <>
          <p>
            This is a read-only demo of synthetic data.{" "}
            {opening ? "You are being signed in as Demo Viewer." : "Explore the demo signs you in as Demo Viewer."}
          </p>
          <VisitorEntry account={visitor} />
        </>
      ) : (
        <p>
          {mode === "enterprise"
            ? "Use Sign in in the header to continue with your organization account."
            : mode === "closed"
              ? "Sign-in is not offered here: this deployment uses development sign-in without naming itself development. An administrator must fix its configuration."
              : "Choose a demo persona in the header to sign in."}
        </p>
      )}
      {mode === "development" && visitor === null && (
        <p className="muted">
          Choose an account to see the product as that account’s roles see it: each is a real session with the roles
          listed, and ADG has no presentation-only personas.
        </p>
      )}
      {mode === "enterprise" && (
        <>
          <p className="muted">
            Enterprise users sign in only through the organization&apos;s identity provider. An administrator grants access
            by role or group assignment in that provider. An account with no ADG role can sign in and will see nothing.
          </p>
          <p className="muted">
            Signing out of ADG does not sign you out of your organization&apos;s sign-in provider. On a shared computer,
            sign out there too.
          </p>
        </>
      )}
      <p className="muted">
        ADG holds permission data for a whole Windows estate. Nothing is shown without an account.
      </p>
      {facts.detail && <p className="muted">{facts.detail}</p>}
    </div>
  );
}
