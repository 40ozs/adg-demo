"use client";

import type { JSX, ReactNode } from "react";
import { createContext, useContext, useEffect, useState } from "react";
import { usePathname } from "next/navigation";

/**
 * Where the reader is going, from the moment they choose it until the page arrives (final fixes, a).
 *
 * A followed internal link (Next handles those clicks itself, so the click arrives already default-prevented), a
 * navigation made in code (`announceNavigation`) and the back and forward buttons start it. `page` is true when the
 * path changes: the title, trail and highlighted sidebar item then switch to the new page at once and the body shows a
 * loading indicator only. A change of the query alone (sort, filter, paging in the same list) is not a page change:
 * the rows stay, dimmed. The shell's trail, sidebar and page frame read this.
 */
export interface Pending {
  /** The destination path (no query). */
  readonly to: string;
  /** The address the click came from: a query-only change ends when the address moves off it. */
  readonly from: string;
  readonly page: boolean;
}

const GIVE_UP_MS = 15_000;

export const NAVIGATING = "adg:navigating";
/** A page change made in code (a form's or the search box's router.push) says so here, so the page is marked as for a link. */
export const announceNavigation = (to: string): void => {
  window.dispatchEvent(new CustomEvent(NAVIGATING, { detail: to }));
};

const Context = createContext<Pending | null>(null);
export const usePendingNav = (): Pending | null => useContext(Context);

const here = (): string => `${window.location.pathname}${window.location.search}`;

export function PendingNavProvider({ children }: { children: ReactNode }): JSX.Element {
  const rendered = usePathname() ?? "/";
  const [pending, setPending] = useState<Pending | null>(null);

  useEffect(() => {
    const start = (to: URL) => {
      if (to.pathname === window.location.pathname && to.search === window.location.search) return;
      setPending({ to: to.pathname, from: here(), page: to.pathname !== window.location.pathname });
    };
    const onClick = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest("a[href]");
      if (!(link instanceof HTMLAnchorElement) || !event.defaultPrevented || link.target === "_blank") return;
      const target = new URL(link.href, window.location.href);
      if (target.origin === window.location.origin) start(target);
    };
    const onAnnounced = (event: Event) => start(new URL(String((event as CustomEvent<string>).detail), window.location.href));
    // Back and forward: the address has already moved, the page has not (the rendered path is still the old one).
    const onPop = () => setPending((now) => (window.location.pathname !== rendered ? { to: window.location.pathname, from: now?.from ?? "", page: true } : now));
    document.addEventListener("click", onClick);
    window.addEventListener(NAVIGATING, onAnnounced);
    window.addEventListener("popstate", onPop);
    return () => {
      document.removeEventListener("click", onClick);
      window.removeEventListener(NAVIGATING, onAnnounced);
      window.removeEventListener("popstate", onPop);
    };
  }, [rendered]);

  // A page change ends when the new path is the one rendered (read as ended at once, forgotten on the next tick). A
  // query-only change ends when the address has moved off the one it started from (polled: Next moves the address in
  // the same commit as the new rows, after our effects). Either gives up after 15 s.
  const arrived = pending !== null && pending.page && rendered === pending.to;
  useEffect(() => {
    if (pending === null) return;
    const clear = arrived ? setTimeout(() => setPending(null), 0) : undefined;
    const poll =
      pending.page || arrived
        ? undefined
        : setInterval(() => {
            if (pending.from !== here()) setPending(null);
          }, 100);
    const giveUp = setTimeout(() => setPending(null), GIVE_UP_MS);
    return () => {
      clearTimeout(clear);
      clearInterval(poll);
      clearTimeout(giveUp);
    };
  }, [pending, arrived]);

  return <Context.Provider value={arrived ? null : pending}>{children}</Context.Provider>;
}
