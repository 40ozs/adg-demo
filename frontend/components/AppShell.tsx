import type { JSX } from "react";
import Link from "next/link";

import { SkipLink } from "enterprise-ui";

import { fetchAuthConfig, fetchRuntime } from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import { DemoEnvironmentIndicator, DevelopmentAuthBanner } from "@/components/Banners";
import { GlobalSearch } from "@/components/GlobalSearch";
import { PrimaryNav } from "@/components/PrimaryNav";
import { SignOutButton } from "@/components/SignOutButton";
import { StartOverButton } from "@/components/StartOverButton";
import { ThemeToggle } from "@/components/ThemeToggle";
import { ThemeProvider } from "@/components/providers/theme-provider";

/**
 * The application shell: the frame every page renders inside.
 *
 * It resolves the viewer once per request and hands the capability list down, so a page
 * never asks "who is this?" for itself. The order of the landmarks is the keyboard order:
 * a skip link, then the header (brand, search, account), then navigation, then main.
 *
 * The demo indicator sits in the header, beside the brand, for the reason the development
 * banner sits above it: whether the data is real is something to know before reading any of
 * it, signed in or not.
 *
 * Signed-out visitors still get the frame, without navigation. Replacing the whole shell
 * with a login form would throw away the one thing they need — the development-mode banner,
 * which has to be visible before anyone signs in, not after.
 *
 * Wrapped in enterprise-ui's ThemeProvider here (rather than in the root layout) so that tests
 * which render `AppShell` directly, without the layout around it, still get theme context --
 * the shell is self-contained the same way it already is for the viewer/config/runtime reads.
 */
export async function AppShell({ children }: { children: React.ReactNode }): Promise<JSX.Element> {
  const [viewer, config, runtime] = await Promise.all([
    currentViewer(),
    fetchAuthConfig(),
    fetchRuntime(),
  ]);
  const demo = runtime.ok && runtime.data.runtime_mode === "demo";
  const capabilities = viewer.status === "signed-in" ? viewer.principal.capabilities : [];

  return (
    <ThemeProvider>
      <div className="shell">
        <SkipLink targetId="main">Skip to main content</SkipLink>

        {config.ok && <DevelopmentAuthBanner config={config.data} />}

        <header className="shell-header">
          <Link className="brand" href="/">
            ADG
            <small className="brand-tagline">Access auditing and governance</small>
          </Link>

          {runtime.ok && <DemoEnvironmentIndicator runtime={runtime.data} />}

          {viewer.status === "signed-in" && <GlobalSearch />}

          <div className="account">
            <ThemeToggle />
            {viewer.status === "signed-in" ? (
              <>
                <span className="account-name">
                  {viewer.principal.display_name ?? viewer.principal.subject}
                  <span className="visually-hidden"> is signed in</span>
                </span>
                {viewer.principal.roles.length === 0 ? (
                  <span className="role-pill account-role">no role</span>
                ) : (
                  viewer.principal.roles.map((role) => (
                    <span key={role} className="role-pill account-role">
                      {role}
                    </span>
                  ))
                )}
                {config.ok && config.data.visitor_account && (
                  <StartOverButton account={config.data.visitor_account} />
                )}
                <SignOutButton />
              </>
            ) : viewer.status === "unavailable" ? (
              <span className="status-bad">API unavailable</span>
            ) : (
              <Link className="button" href="/login">
                Sign in
              </Link>
            )}
          </div>
        </header>

        <div className={viewer.status === "signed-in" ? "shell-body" : "shell-body shell-body-plain"}>
          {viewer.status === "signed-in" && <PrimaryNav capabilities={capabilities} />}
          <main className="shell-main" id="main" tabIndex={-1}>
            {children}
          </main>
        </div>

        <footer className="shell-footer">
          Read-only by default. ADG observes and explains access; it does not change
          permissions.
          {demo && (
            <>
              {" "}
              Demo environment: the organization and its data are fictional, and no directory or
              file server is connected.
            </>
          )}
        </footer>
      </div>
    </ThemeProvider>
  );
}
