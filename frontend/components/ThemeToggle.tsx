"use client";

import type { JSX } from "react";
import { useTheme, type ThemePreference } from "enterprise-ui";

const OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string }> = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

/**
 * Light/dark/system theme toggle, wired to enterprise-ui's ThemeProvider (see
 * `components/providers/theme-provider.tsx` and `app/layout.tsx`). One control in the
 * header's account cluster, not a settings page.
 */
export function ThemeToggle(): JSX.Element {
  const { preference, setPreference } = useTheme();

  return (
    <label className="theme-toggle">
      <span className="visually-hidden">Theme</span>
      <select
        value={preference}
        onChange={(event) => setPreference(event.target.value as ThemePreference)}
      >
        {OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
