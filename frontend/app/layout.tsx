import type { Metadata } from "next";
import { buildNoFlashScript } from "enterprise-ui";

import { AppShell } from "@/components/AppShell";

import "./globals.css";
import "enterprise-ui/styles.css";

export const metadata: Metadata = {
  title: "ADG",
  description: "Windows-domain share-access auditing and governance",
};

/**
 * Every page renders inside the shell, and the shell resolves the viewer server-side.
 *
 * `force-dynamic` because every page depends on the session cookie and on collection state.
 * A statically rendered shell would serve one user's identity to the next -- and would serve
 * a coverage banner from whenever the build ran, which is exactly the stale reassurance this
 * product must not give.
 */
export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Sets the resolved theme on <html> before first paint/hydration, reading the same
            logic the ThemeProvider uses client-side, so there is no flash of the wrong theme
            and no hydration mismatch. */}
        <script dangerouslySetInnerHTML={{ __html: buildNoFlashScript() }} />
      </head>
      <body>
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
