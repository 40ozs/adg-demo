"use client";

import type { JSX, ReactNode } from "react";
import { createContext, useContext } from "react";

/**
 * Which sign-in the header offers, for the sentence a signed-out page shows under "Sign in to view ...".
 * Development authentication lists demo personas in the header; an enterprise deployment has a single Sign in that
 * goes to the organization's identity provider. Wording only: nothing here grants or checks anything.
 */
const Context = createContext<SignInModeName>("development");

/** "unavailable": the sign-in options could not be read, so nobody can sign in (the header says so). "closed": development sign-in is reported but refused (the deployment does not name itself development). */
type SignInModeName = "development" | "enterprise" | "unavailable" | "closed";

/** The public demo's visitor account ("Explore the demo"), or null: always null outside development mode. */
const VisitorContext = createContext<string | null>(null);

export function SignInModeProvider({
  mode,
  visitor = null,
  children,
}: {
  mode: SignInModeName;
  visitor?: string | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <Context.Provider value={mode}>
      <VisitorContext.Provider value={mode === "development" ? visitor : null}>{children}</VisitorContext.Provider>
    </Context.Provider>
  );
}

export const useSignInMode = (): SignInModeName => useContext(Context);
export const useVisitorAccount = (): string | null => useContext(VisitorContext);
