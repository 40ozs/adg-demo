// PORT: copied from CSW frontend/src/components/ThemeToggle.test.tsx @ 0663c96 (sha256 a02bcb3f2a5298086d94fa17769f895ef34bb1587c3c6565049bd0e4015d94f3).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThemeProvider } from "enterprise-ui";
import { beforeEach, describe, expect, it } from "vitest";

import { ThemeToggle } from "@/components/ThemeToggle";

const KEY = "eui-theme-preference";
/* eslint-disable no-restricted-properties -- the theme choice is the one thing stored per application and browser */
const store = () => window.localStorage;

function renderToggle() {
  return render(
    <ThemeProvider>
      <ThemeToggle />
    </ThemeProvider>,
  );
}
const toggle = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "Theme" });

describe("ThemeToggle", () => {
  beforeEach(() => {
    store().clear();
  });

  it("offers System, Light, Dark in that order and defaults to System", () => {
    renderToggle();
    const select = toggle();
    expect([...select.options].map((o) => o.textContent)).toEqual(["System", "Light", "Dark"]);
    expect(select.value).toBe("system");
  });

  it("saves the choice and restores it on the next visit", async () => {
    const visit = renderToggle();
    await userEvent.selectOptions(toggle(), "dark");
    expect(store().getItem(KEY)).toBe("dark");
    expect(document.documentElement.getAttribute("data-eui-theme")).toBe("dark");
    visit.unmount(); // a new visit
    renderToggle();
    expect(toggle().value).toBe("dark");
  });

  it.each(["", "blue", "DARK", "{}", "null"])("ignores the stored value %j and falls back to System", (bad) => {
    store().setItem(KEY, bad);
    renderToggle();
    expect(toggle().value).toBe("system");
  });
});
