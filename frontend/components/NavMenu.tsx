"use client";

import type { JSX, ReactNode } from "react";
import { createContext, useContext, useEffect, useState } from "react";
import { usePathname } from "next/navigation";

import { NAVIGATING } from "@/components/PendingNav";

/**
 * The Menu disclosure below 1024 px (CSW's behaviour): a header button opens the sidebar for the page it was opened
 * on, and navigating elsewhere closes it. The button lives in the header and the list in the sidebar, so the open
 * state is shared through this context; at 1024 px and up CSS ignores it and the sidebar is always shown.
 */
const Context = createContext<{ open: boolean; toggle: () => void }>({ open: false, toggle: () => undefined });

export function NavMenuProvider({ children }: { children: ReactNode }): JSX.Element {
  const pathname = usePathname() ?? "/";
  const [openedOn, setOpenedOn] = useState<string | null>(null);
  const open = openedOn === pathname;
  // Choosing a page (a link in the panel, or the search box) closes the Menu at once, not when the next page has loaded.
  useEffect(() => {
    const close = () => setOpenedOn(null);
    const onClick = (event: MouseEvent) => {
      if ((event.target as Element | null)?.closest("#primary-nav a[href]") !== null) close();
    };
    document.addEventListener("click", onClick);
    window.addEventListener(NAVIGATING, close);
    return () => {
      document.removeEventListener("click", onClick);
      window.removeEventListener(NAVIGATING, close);
    };
  }, []);
  return <Context.Provider value={{ open, toggle: () => setOpenedOn(open ? null : pathname) }}>{children}</Context.Provider>;
}

export const useNavMenu = () => useContext(Context);

export function MenuToggle(): JSX.Element {
  const { open, toggle } = useNavMenu();
  return (
    <button type="button" className="button button-secondary nav-toggle" aria-expanded={open} aria-controls="primary-nav" onClick={toggle}>
      Menu
    </button>
  );
}
