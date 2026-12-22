"use client";

// enterprise-ui's ThemeProvider uses client-only hooks (useState/useEffect) but ships without
// its own "use client" directive (it's a framework-agnostic package, also consumed by Vite
// apps). Re-exporting it through a directive-bearing file is the documented Next.js pattern for
// wrapping third-party components that aren't client-boundary-aware, so the root layout (a
// server component) can render it without a "cannot use hooks" build error.
export { ThemeProvider } from "enterprise-ui";
