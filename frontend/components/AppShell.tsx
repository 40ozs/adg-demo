import type { JSX } from "react";
import Link from "next/link";

import { SkipLink } from "enterprise-ui";

import { fetchAuthConfig, fetchRuntime } from "@/lib/api/adg";
import { dataClockText, fetchReportingClock } from "@/lib/reporting-clock";
import { currentViewer } from "@/lib/auth/current";
import { VisitorEntry } from "@/app/login/LoginForm";
import { DemoEntryProvider } from "@/components/DemoEntry";
import { DemoEnvironmentIndicator, DemoEnvironmentWording, DevelopmentAuthBanner, EnvironmentLabel } from "@/components/Banners";
import { ListStateMemory, RouteBreadcrumbs } from "@/components/Breadcrumbs";
import { GlobalSearch } from "@/components/GlobalSearch";
import { PageFrame } from "@/components/PageFrame";
import { PrimaryNav } from "@/components/PrimaryNav";
import { MenuToggle, NavMenuProvider } from "@/components/NavMenu";
import { PendingNavProvider } from "@/components/PendingNav";
import { PersonaControl } from "@/components/PersonaControl";
import { SignInModeProvider } from "@/components/SignInMode";
import { API_DOWN_SENTENCE } from "@/lib/auth/accounts";
import { developmentSignInAvailable } from "@/lib/auth/development";
import { resolveEnvironmentLabel } from "@/lib/config";
import { NAV_ITEMS } from "@/lib/nav";
import { SuiteSwitcher } from "@/components/SuiteSwitcher";
import { PermissionsProvider } from "@/components/table/permissions";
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
 * Signed-out visitors still get the whole frame: the sidebar, and in the header CSW's persona list and Sign in. There is
 * no separate sign-in screen, and the development-mode banner, which has to be visible before anyone signs in, stays
 * above the header. The sidebar lists every section while signed out (as CSW's does); each page then says "Sign in to
 * view ..." until the API has been given a session, because the API, not this list, decides who may read what.
 *
 * Header, one row: [Menu below 1024 px] brand, Suite, the environment label, the persona control, theme. The global
 * search and the data clock sit at the top of the sidebar, so the header stays one row at 1366 px. Below 768 px the
 * header keeps two rows (Menu, brand, short environment label; then the persona and Sign in / Sign out): Suite, the
 * theme and the full environment wording move to the top of the Menu panel (`.nav-extras`, hidden from 768 px up).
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
  // The operator's label (DEV, UAT, ...), shown signed in or out; a demo keeps only its own indicator.
  const environmentLabel = demo ? null : resolveEnvironmentLabel();
  const capabilities = viewer.status === "signed-in" ? viewer.principal.capabilities : [];
  // The sidebar shows every section to someone who is not signed in (a courtesy list: the API decides access).
  const navCapabilities =
    viewer.status === "signed-out" || viewer.status === "unavailable"
      ? NAV_ITEMS.flatMap((item) => (item.requires === null ? [] : [item.requires]))
      : capabilities;
  // The one data clock the sidebar states (a demo's declared time, else the API's response time).
  const clockText = dataClockText(await fetchReportingClock(Promise.resolve(runtime), new Date()));
  // Local sign-in exists only where the API offers development accounts (and never for the public demo's visitor account).
  const visitor = config.ok ? (config.data.visitor_account ?? null) : null;
  const developmentOffered = config.ok && developmentSignInAvailable(config.data);
  const accounts = developmentOffered ? config.data.development_accounts.filter((account) => account !== visitor) : [];
  const enterprise = config.ok && !config.data.development;
  // The API reports development sign-in but does not name itself development: no accounts are offered (the banner still warns).
  const closed = config.ok && config.data.development && !developmentOffered;
  // "Explore the demo" is offered only where development sign-in is offered and the API names a visitor account: never in
  // enterprise mode, and never where development is reported but refused.
  const demoVisitor = developmentOffered ? visitor : null;
  // A public demo opens by itself for a visitor who is signed out and did not choose to sign out. Decided here, on the
  // server, so the first paint is already the loading state. Enterprise, closed and no-visitor deployments: never.
  const autoEntry = viewer.status === "signed-out" && demoVisitor !== null && viewer.markedSignedOut !== true;
  // Nobody can sign in: say so in the header and in the signed-out card, never "choose a persona".
  const authDown = viewer.status === "unavailable" || (viewer.status === "signed-out" && !config.ok);

  return (
    <ThemeProvider>
      <SignInModeProvider
        mode={authDown ? "unavailable" : enterprise ? "enterprise" : closed ? "closed" : "development"}
        visitor={demoVisitor}
      >
        <ConditionalEntry account={demoVisitor} auto={autoEntry} signedIn={viewer.status === "signed-in"}>
        <NavMenuProvider>
          <PendingNavProvider>
          <div className="shell">
            <SkipLink targetId="main">Skip to main content</SkipLink>
            <ListStateMemory />

            {config.ok && <DevelopmentAuthBanner config={config.data} />}

            <header className="shell-header">
              <MenuToggle />
              <Link className="brand" href="/">
                ADG
                <small className="brand-tagline">Access auditing and governance</small>
              </Link>

              <SuiteSwitcher />

              {runtime.ok && <DemoEnvironmentIndicator runtime={runtime.data} />}
              {environmentLabel !== null && <EnvironmentLabel label={environmentLabel} className="env-label" />}

              <div className="header-controls">
                {viewer.status === "anonymous" && (
                  <>
                    <span className="persona-active">
                      Anonymous visitor
                      <span className="visually-hidden"> (read-only: the server gives visitors viewer level)</span>
                    </span>
                    <span className="role-pill account-role">read-only</span>
                  </>
                )}
                {authDown ? (
                  <span className="persona-error" role="alert">
                    {API_DOWN_SENTENCE}
                  </span>
                ) : (
                  <PersonaControl
                    accounts={accounts}
                    enterprise={enterprise}
                    signedIn={
                      viewer.status === "signed-in"
                        ? { name: viewer.principal.display_name ?? viewer.principal.subject, roles: viewer.principal.roles }
                        : null
                    }
                  />
                )}
                {!authDown && viewer.status === "signed-out" && demoVisitor !== null && (
                  <VisitorEntry account={demoVisitor} errorClassName="persona-error" header />
                )}
                {viewer.status === "signed-in" && visitor !== null && <StartOverButton account={visitor} />}
                <ThemeToggle />
              </div>
            </header>

            <div className="shell-body">
              <PrimaryNav
                capabilities={navCapabilities}
                top={
                  <>
                    <div className="nav-extras">
                      {runtime.ok && <DemoEnvironmentWording runtime={runtime.data} />}
                      {environmentLabel !== null && <EnvironmentLabel label={environmentLabel} className="nav-env" />}
                      <SuiteSwitcher />
                      <ThemeToggle />
                    </div>
                    <div className="nav-tools">
                      {viewer.status === "signed-in" && <GlobalSearch />}
                      {clockText !== null && <p className="data-clock">{clockText}</p>}
                    </div>
                  </>
                }
              />
              <div className="shell-content">
                <main className="shell-main" id="main" tabIndex={-1}>
                  {viewer.status === "signed-in" && <RouteBreadcrumbs />}
                  <PermissionsProvider permissions={capabilities}>
                    <PageFrame>{children}</PageFrame>
                  </PermissionsProvider>
                </main>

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
            </div>

          </div>
          </PendingNavProvider>
        </NavMenuProvider>
        </ConditionalEntry>
      </SignInModeProvider>
    </ThemeProvider>
  );
}

/** The entry provider only where there is a visitor account; elsewhere the shell is exactly as before. */
function ConditionalEntry({
  account,
  auto,
  signedIn,
  children,
}: {
  account: string | null;
  auto: boolean;
  signedIn: boolean;
  children: React.ReactNode;
}): JSX.Element {
  return account === null ? (
    <>{children}</>
  ) : (
    <DemoEntryProvider account={account} auto={auto} signedIn={signedIn}>
      {children}
    </DemoEntryProvider>
  );
}
