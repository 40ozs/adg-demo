// PORT: copied from CSW frontend/src/components/table/useScrollRestore.test.tsx @ 0663c96 (sha256 94a696e8e5aafbc52d907570cc844937baec1cec33324b5044840d4ba63a18ea).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useScrollRestore } from "@/components/table/useScrollRestore";

const scrollTo = vi.fn();

describe("useScrollRestore", () => {
  beforeEach(() => {
    sessionStorage.clear();
    window.history.replaceState(null, "", "/certificates#sort=display_name");
    scrollTo.mockClear();
    window.scrollTo = scrollTo;
  });

  it("restores the position stored for this exact list address, once its rows are on the page", () => {
    sessionStorage.setItem("ebm.adg.scroll./certificates#sort=display_name", "640");
    const { rerender } = renderHook(({ ready }) => {
      useScrollRestore(true, ready);
    }, { initialProps: { ready: false } });
    expect(scrollTo).not.toHaveBeenCalled();
    rerender({ ready: true });
    expect(scrollTo).toHaveBeenCalledOnce();
    expect(scrollTo).toHaveBeenCalledWith(0, 640);
    rerender({ ready: true });
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it("does not restore another list state's position, and a table that does not own the page restores nothing", () => {
    sessionStorage.setItem("ebm.adg.scroll./certificates#sort=-display_name", "640");
    renderHook(() => {
      useScrollRestore(true, true);
    });
    renderHook(() => {
      useScrollRestore(false, true);
    });
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("writes the position as the page scrolls, under the address it is scrolled at", async () => {
    renderHook(() => {
      useScrollRestore(true, true);
    });
    Object.defineProperty(window, "scrollY", { value: 321, configurable: true });
    window.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => {
      expect(sessionStorage.getItem("ebm.adg.scroll./certificates#sort=display_name")).toBe("321");
    });
  });
});
