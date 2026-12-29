"use client";

import type { JSX, ReactNode } from "react";
import { createContext, useContext } from "react";

/**
 * Which sign-in the header offers, for the sentence a signed-out page shows under "Sign in to view ...".
 * Development authentication lists demo personas in the header; an enterprise deployment has a single Sign in that
 * goes to the organization's identity provider. Wording only: nothing here grants or checks anything.
 */
const Context = createContext<SignInModeName>("development");

/** "unavailable": the sign-in options could not be read, so nobody can sign in (the header says so). */
type SignInModeName = "development" | "enterprise" | "unavailable";

export function SignInModeProvider({ mode, children }: { mode: SignInModeName; children: ReactNode }): JSX.Element {
  return <Context.Provider value={mode}>{children}</Context.Provider>;
}

export const useSignInMode = (): SignInModeName => useContext(Context);
