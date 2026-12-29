"use client";

import { useRouter } from "next/navigation";
import type { JSX } from "react";
import { useState } from "react";

import { signInAs } from "@/lib/auth/sign-in";

/**
 * "Explore the demo" (B12F T1): one button that signs a visitor in as the deployment's visitor
 * account, which startup holds to viewer level. A click, never a GET: an automatic sign-in would
 * mint sessions for crawlers and turn a page load into a cookie-setting state change.
 */
export function VisitorEntry({ account }: { account: string }): JSX.Element {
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
      router.push("/");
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
        <p className="status-bad" role="alert">
          {error}
        </p>
      )}
      <button type="button" className="button" disabled={busy} onClick={() => void explore()}>
        {busy ? "Opening the demo…" : "Explore the demo"}
      </button>
    </>
  );
}
