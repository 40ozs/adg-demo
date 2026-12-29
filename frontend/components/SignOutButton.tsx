"use client";

import { useRouter } from "next/navigation";
import type { JSX } from "react";
import { announceNavigation } from "@/components/PageFrame";
import { useState } from "react";

import { clearRecent } from "@/lib/recent";

/** Shown next to the control when the logout request did not succeed; the header stays signed in. */
export const SIGN_OUT_FAILED = "Sign-out failed. You are still signed in. Try again.";

/**
 * Sign out.
 *
 * A POST rather than a link: a GET that ends a session can be triggered by any image tag on
 * any page, and being signed out by a third party's markup is a real annoyance even when it
 * is not a breach.
 *
 * Only a 2xx answer means the session ended. On any other answer, or when the request never arrived, the page does not
 * say it did: the control stays, a polite live region says so, and the session state is read again.
 */
export function SignOutButton(): JSX.Element {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  return (
    <span className="sign-out">
      <button
        type="button"
        className="button button-secondary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setFailed(false);
          // Before the request, so a logout that hangs or fails has already cleared the list.
          clearRecent();
          try {
            const response = await fetch("/api/auth/logout", { method: "POST" });
            if (!response.ok) {
              throw new Error(`The logout request answered ${response.status}.`);
            }
            announceNavigation("/");
            router.push("/");
            // The shell is a server component; without this it would re-render from the
            // cache and keep showing the account that just signed out.
            router.refresh();
          } catch {
            setFailed(true);
            // Read the session again: the header shows whatever is now true.
            router.refresh();
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Signing out…" : "Sign out"}
      </button>
      <span className="sign-out-status" role="status" aria-live="polite">
        {failed ? SIGN_OUT_FAILED : ""}
      </span>
    </span>
  );
}
