"use client";

import { useRouter } from "next/navigation";
import type { JSX } from "react";
import { useState } from "react";

import { safeReturnPath } from "@/lib/auth/return-path";
import { signInAs } from "@/lib/auth/sign-in";

/**
 * "Explore the demo" (B12F T1): one button that signs a visitor in as the deployment's visitor
 * account, which startup holds to viewer level. A click, never a GET: an automatic sign-in would
 * mint sessions for crawlers and turn a page load into a cookie-setting state change.
 *
 * Shown on the demo landing, in the signed-out notice and in the header. After sign-in the visitor stays on the page
 * they asked for, filters included; anything that is not a plain page inside ADG is the Overview.
 */
export function VisitorEntry({ account, errorClassName = "status-bad" }: { account: string; errorClassName?: string }): JSX.Element {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function explore(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const refusal = await signInAs(account);
      if (refusal !== null) {
        setError(refusal);
        return;
      }
      const { pathname, search, hash, origin } = window.location;
      router.push(safeReturnPath(pathname === "/" ? "/" : pathname + search + hash, origin));
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error !== null && (
        <p className={errorClassName} role="alert">
          {error}
        </p>
      )}
      <button type="button" className="button" disabled={busy} onClick={() => void explore()}>
        {busy ? "Opening the demo…" : "Explore the demo"}
      </button>
    </>
  );
}
