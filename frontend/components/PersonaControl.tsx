"use client";

import { useRouter } from "next/navigation";
import type { JSX } from "react";
import { useId, useState } from "react";

import { useDemoEntry } from "@/components/DemoEntry";
import { SignOutButton } from "@/components/SignOutButton";
import { accountOptionLabel, rolesStatement } from "@/lib/auth/accounts";
import { returnCookie } from "@/lib/auth/return-path";
import { signInAs } from "@/lib/auth/sign-in";

/**
 * The header's sign-in, in CSW's pattern (owner decision, shell and sign-in).
 *
 * Signed out: "Not signed in", a labelled persona list whose first option is "Choose a demo persona", and a primary
 * "Sign in". Signed in: "Signed in as <Name> (Role)" and "Sign out"; switching user is Sign out, choose, Sign in.
 *
 * Presentation only: Sign in calls the existing development login (`signInAs`, `POST /api/auth/dev-login`) with the
 * same body the old /login buttons sent, and Sign out the existing `POST /api/auth/logout`. The list is rendered only
 * where the API offers development accounts; an enterprise deployment gets one link to its identity provider.
 */
export function PersonaControl({
  accounts,
  signedIn,
  enterprise,
}: {
  /** Development accounts the API offers; empty where there is no local sign-in. */
  accounts: readonly string[];
  /** The principal the session holds, as the API described it; null when nobody is signed in. */
  signedIn: { name: string; roles: readonly string[] } | null;
  /** True when the deployment signs in through the organization's identity provider. */
  enterprise: boolean;
}): JSX.Element {
  const router = useRouter();
  const opening = useDemoEntry()?.phase === "opening";
  const selectId = useId();
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (signedIn !== null) {
    return (
      <div className="persona">
        <p className="persona-active" aria-live="polite">
          <span className="persona-prefix">Signed in as </span>
          <strong>{signedIn.name}</strong>
          <span className="persona-roles"> ({rolesStatement(signedIn.roles)})</span>
        </p>
        <SignOutButton />
      </div>
    );
  }

  if (enterprise) {
    return (
      <div className="persona">
        <p className="persona-active persona-state">Not signed in</p>
        {/* The page asked for travels in a short-lived cookie, never in this address (proxies log addresses). Without
            script the link still works and lands on the Overview. */}
        <a
          className="button button-primary"
          href="/api/auth/oidc/start"
          onClick={() => {
            document.cookie = returnCookie(window.location);
          }}
        >
          Sign in
        </a>
      </div>
    );
  }

  async function signIn(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const refusal = await signInAs(selected);
      if (refusal !== null) {
        setError(refusal);
        return;
      }
      setSelected("");
      // The shell is a server component; without this it would re-render from cache, still showing the signed-out header.
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  // The public demo is opening by itself: not "Not signed in" (the page body is the live region).
  if (opening) {
    return (
      <div className="persona">
        <p className="persona-active persona-state" aria-hidden="true">
          Opening the demo…
        </p>
      </div>
    );
  }

  // Nothing to choose (the hosted viewer-only demo offers only its visitor account): say so and show no dead picker.
  if (accounts.length === 0) {
    return (
      <div className="persona">
        {error !== null ? (
          <p className="persona-error" role="alert">
            {error}
          </p>
        ) : (
          <p className="persona-active persona-state">Not signed in</p>
        )}
      </div>
    );
  }

  return (
    <form
      className="persona"
      onSubmit={(event) => {
        event.preventDefault();
        if (selected !== "") void signIn();
      }}
    >
      {error !== null ? (
        <p className="persona-error" role="alert">
          {error}
        </p>
      ) : (
        <p className="persona-active persona-state">Not signed in</p>
      )}
      <label htmlFor={selectId} className="visually-hidden">
        Demo persona
      </label>
      <select
        id={selectId}
        value={selected}
        onChange={(event) => {
          setSelected(event.target.value);
        }}
        disabled={accounts.length === 0 || busy}
      >
        <option value="">Choose a demo persona</option>
        {accounts.map((account) => (
          <option key={account} value={account}>
            {accountOptionLabel(account)}
          </option>
        ))}
      </select>
      <button type="submit" className="button button-primary" disabled={selected === "" || busy}>
        {busy ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
