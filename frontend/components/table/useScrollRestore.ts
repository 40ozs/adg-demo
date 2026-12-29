// PORT: copied from CSW frontend/src/components/table/useScrollRestore.ts @ 0663c96 (sha256 4c0e131a387cf25d1aa83bbf66e35e7371f0045affc63413a8fb1311a6adea22).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
"use client";

/**
 * Return from a detail page restores the list's scroll position (design contract §5, G-12), per list address as the
 * reference prototype does (`csw-reference/table.js`): `sessionStorage["ebm.csw.scroll." + path + fragment]`. The
 * position is written as the page scrolls (a client-side navigation fires no `pagehide`), and read once, when the
 * list's first rows are on the page and so the page is tall enough to scroll there.
 */
import { useEffect, useRef } from "react";

export const SCROLL_PREFIX = "ebm.adg.scroll.";
const key = (prefix: string) => `${prefix}${window.location.pathname}${window.location.hash}`;

export function useScrollRestore(enabled: boolean, ready: boolean, prefix: string = SCROLL_PREFIX): void {
  const restored = useRef(false);
  useEffect(() => {
    if (!enabled || !ready) return;
    // Read first, then listen: the scroll to the top a navigation makes must not overwrite what is to be restored.
    if (!restored.current) {
      restored.current = true;
      try {
        const y = Number(sessionStorage.getItem(key(prefix)) ?? 0);
        if (Number.isFinite(y) && y > 0) window.scrollTo(0, y);
      } catch {
        // storage unavailable: no restoration, never an error
      }
    }
    let frame = 0;
    const save = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        try {
          sessionStorage.setItem(key(prefix), String(Math.round(window.scrollY)));
        } catch {
          // storage unavailable
        }
      });
    };
    window.addEventListener("scroll", save, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", save);
    };
  }, [enabled, ready, prefix]);
}
