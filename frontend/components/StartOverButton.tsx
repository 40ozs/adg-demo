"use client";

import { useRouter } from "next/navigation";
import type { JSX } from "react";
import { announceNavigation } from "@/components/PageFrame";
import { useState } from "react";

import { signInAs } from "@/lib/auth/sign-in";
import { clearRecent } from "@/lib/recent";

/**
 * "Start over" on a public demo release (B12F T7): a fresh visitor session.
 *
 * Not a reset route (C13 keeps `reset: null` for LIVE_READ_ONLY): a visitor owns no server
 * state, so starting over is clearing this tab's state and one sign-in, which revokes the token
 * it replaces after the new one is issued. A failed sign-in keeps the current session.
 */
export function StartOverButton({ account }: { account: string }): JSX.Element {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          clearRecent();
          try {
            const refusal = await signInAs(account);
            if (refusal !== null) {
              setError(refusal);
              return;
            }
            announceNavigation("/");
            router.push("/");
            router.refresh();
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Starting over…" : "Start over"}
      </button>
      {error !== null && (
        <span className="status-bad" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
