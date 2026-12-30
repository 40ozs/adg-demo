"use client";

import { useRouter } from "next/navigation";
import type { JSX, ReactNode } from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useTransition } from "react";

import { safeReturnPath } from "@/lib/auth/return-path";
import { signIn } from "@/lib/auth/sign-in";

/**
 * Opening a public demo (owner decision 01 §3): where the API names a visitor account and nobody is signed in, the
 * browser itself signs in as that account, once, by the same POST the "Explore the demo" button sends. Never on a GET,
 * so a crawler that only fetches pages mints no session; the API limits sign-ins per client address as well.
 *
 * `auto` is decided by the server (signed out, a visitor account, development sign-in offered, no sign-out marker) so
 * the first paint is already "Opening the demo…". Every failure ends in the button with a plain message; one attempt
 * per tab (a module flag, and a sessionStorage code so a reload after a failure does not try again).
 */
export const NO_ATTEMPT_KEY = "adg_demo_entry";
export const RATE_MESSAGE = "Too many sign-ins from your network in the last minute. Wait a minute, then choose Explore the demo.";
export const FAILED_MESSAGE = "The demo could not open. Choose Explore the demo to try again.";
export const COOKIES_MESSAGE = "Your browser did not keep the demo session. Allow cookies for this site, then choose Explore the demo.";

type Code = "started" | "rate" | "failed" | "cookies";
const MESSAGES: Record<Exclude<Code, "started">, string> = { rate: RATE_MESSAGE, failed: FAILED_MESSAGE, cookies: COOKIES_MESSAGE };

/** The tab's attempt record; storage may be blocked, and then only the module flag guards. */
const store = {
  get: (): string | null => {
    try {
      return sessionStorage.getItem(NO_ATTEMPT_KEY);
    } catch {
      return null;
    }
  },
  set: (code: Code | null): void => {
    try {
      if (code === null) sessionStorage.removeItem(NO_ATTEMPT_KEY);
      else sessionStorage.setItem(NO_ATTEMPT_KEY, code);
    } catch {
      /* shortcut: blocked storage leaves only the per-page-load flag; a reload may then try once more */
    }
  },
};

/** Set once per page load; the sessionStorage code covers a reload. */
let attempted = false;
/** This page load's failure, so a provider that remounts after it shows it again instead of "Opening the demo…". */
let lastFailure: Exclude<Code, "started"> | null = null;
type Failure = { code: Exclude<Code, "started">; detail: string | null };
/** Providers mounted while this page load's attempt is still running: told when it fails (review L-1). */
const failureListeners = new Set<(failure: Failure) => void>();

export interface Entry {
  phase: "idle" | "opening" | "failed";
  message: string | null;
  /** The API's own sentence, shown muted under `message` when it reads as one. */
  detail: string | null;
  busy: boolean;
  /** One sign-in as the visitor account; a second call while one is in flight does nothing. */
  enter: () => Promise<void>;
}

const Context = createContext<Entry | null>(null);
export const useDemoEntry = (): Entry | null => useContext(Context);

const isSentence = (text: string | null): text is string =>
  text !== null && text.length <= 200 && /^[A-Z][^\n]*[.!?]$/.test(text) && !/^Sign-in failed with status/.test(text);

export function DemoEntryProvider({
  account,
  auto,
  signedIn,
  children,
}: {
  account: string;
  auto: boolean;
  signedIn: boolean;
  children: ReactNode;
}): JSX.Element {
  const router = useRouter();
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);
  const refreshing = useRef(false);
  const isAuto = useRef(false);

  // A failure belongs to the visitor who met it: once the server shows somebody signed in, it is forgotten.
  if (signedIn && failure !== null) setFailure(null);

  const fail = useCallback((code: Exclude<Code, "started">, detail: string | null = null) => {
    lastFailure = code;
    store.set(code);
    setFailure({ code, detail });
    // A provider that remounted while this attempt ran would otherwise stay on "Opening the demo…".
    for (const listener of failureListeners) listener({ code, detail });
  }, []);

  const enter = useCallback(async (): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    lastFailure = null;
    setBusy(true);
    setFailure(null);
    try {
      const outcome = await signIn(account);
      if (!outcome.ok) {
        fail(outcome.status === 429 ? "rate" : "failed", outcome.status === 429 || !isSentence(outcome.detail) ? null : outcome.detail);
        return;
      }
      // The address is already the page asked for, so refresh it in place: no navigation, nothing to drop or double.
      // Only an address that is not a plain ADG page is replaced, by the Overview.
      const { pathname, search, hash, origin } = window.location;
      const here = pathname + search + hash;
      const target = safeReturnPath(pathname === "/" ? "/" : here, origin);
      refreshing.current = true;
      if (target !== here) router.replace(target);
      startTransition(() => router.refresh());
    } catch {
      fail("failed");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [account, fail, router]);

  // The one automatic attempt per tab.
  useEffect(() => {
    if (!auto) return;
    if (attempted) {
      // Remounted in the same page load (the shell re-rendered after a failure): show that failure again.
      // Functional and idempotent: an effect that runs again (a router whose identity changes) changes nothing.
      const restored = lastFailure;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- module state, read after mount
      if (restored !== null) setFailure((current) => current ?? { code: restored, detail: null });
      // The attempt may still be running in a provider that has since unmounted: hear its outcome here.
      const listener = (next: Failure): void => setFailure(next);
      failureListeners.add(listener);
      return () => {
        failureListeners.delete(listener);
      };
    }
    attempted = true;
    const prior = store.get();
    if (prior !== null) {
      // sessionStorage is not readable on the server, so the first paint cannot know: this is the sync after hydration.
      // After a reload the "last minute" of a 429 is long gone: say only that it did not open.
      fail(prior === "cookies" ? "cookies" : "failed");
      return;
    }
    store.set("started");
    isAuto.current = true;
    void enter();
  }, [auto, enter, fail]);

  // Once the server says who is here: signed in, the tab may try again after a later expiry; still signed out after a 200,
  // the browser dropped the cookie, and nothing signs in again by itself.
  useEffect(() => {
    if (signedIn) {
      attempted = false;
      lastFailure = null;
      store.set(null);
    }
    if (!refreshing.current || pending) return;
    refreshing.current = false;
    if (signedIn) {
      if (!isAuto.current) document.getElementById("main")?.focus();
      isAuto.current = false;
    } else {
      // The refresh finished and the server still sees nobody: the end of a router transition, which only an effect sees.
      // eslint-disable-next-line react-hooks/set-state-in-effect -- as above
      fail("cookies");
    }
  }, [pending, signedIn, fail]);

  const entry = useMemo<Entry>(
    () => ({
      // Decided by the props the server rendered: while an automatic entry applies and has not failed, the demo is opening.
      phase: failure !== null ? "failed" : auto && !signedIn ? "opening" : "idle",
      message: failure === null ? null : MESSAGES[failure.code],
      detail: failure?.detail ?? null,
      busy,
      enter,
    }),
    [auto, signedIn, failure, busy, enter],
  );
  return <Context.Provider value={entry}>{children}</Context.Provider>;
}

/** Test seam: forget this page load's attempt (a new tab). */
export function resetDemoEntryForTests(): void {
  attempted = false;
  lastFailure = null;
  failureListeners.clear();
}
