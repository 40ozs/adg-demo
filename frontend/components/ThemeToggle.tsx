// PORT: copied from CSW frontend/src/components/ThemeToggle.tsx @ 0663c96 (sha256 10f0a3dce8f1b4117c308f7ab7cf9c9fc07f21108bd74c5a580e0f6c1b121973).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
"use client";

import { useTheme, type ThemePreference } from "enterprise-ui";
import { useSyncExternalStore } from "react";

const OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string }> = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/** Light/dark/system theme control, wired to enterprise-ui's ThemeProvider (see AppShell.tsx). */
export function ThemeToggle() {
  const { preference, setPreference } = useTheme();
  // The page is prerendered with "System"; the stored choice is only known in the browser. Show it from the first render after
  // hydration, so a stored Dark never reads "System" on a dark page (a hydrated select keeps the prerendered option otherwise).
  const hydrated = useSyncExternalStore(
    () => () => undefined,
    () => true,
    () => false,
  );

  return (
    <label className="theme-toggle">
      <span className="visually-hidden">Theme</span>
      <select
        value={hydrated ? preference : "system"}
        onChange={(event) => {
          setPreference(event.target.value as ThemePreference);
        }}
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
