// @vitest-environment jsdom
/**
 * B12F T1 and T7 in the web tier: "Explore the demo" on a public demo release, "Start over",
 * and simulation write controls disabled with the demo policy's own reason.
 *
 * `fetch` is a spy throughout, so each test sees the one request a click makes.
 */

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "@/components/AppShell";
import { DemoLanding } from "@/components/DemoLanding";
import { SignedOutNoticeView } from "@/components/SignedOutNoticeView";
import { VisitorEntry } from "@/app/login/LoginForm";
import { SimulationEditor } from "@/components/SimulationEditor";
import { SimulationRerun } from "@/components/SimulationDetail";
import { StartOverButton } from "@/components/StartOverButton";
import * as adg from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import type { AuthConfig, DemoPolicyEntry } from "@/lib/contracts";
import { RECENT_STORAGE_KEY, recordRecent } from "@/lib/recent";
import { recentOwner } from "@/lib/recent-owner";
import { RERUN_ROUTE, STORE_ROUTE, demoRefusal } from "@/lib/simulation";

import { simReport } from "./simulation-factories";

const push = vi.fn();
const replace = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace, refresh }),
  usePathname: () => window.location.pathname,
}));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock("@/lib/api/adg", () => ({
  fetchAuthConfig: vi.fn(),
  fetchRuntime: vi.fn(),
  fetchDemoInfo: vi.fn(() => Promise.resolve({ ok: false, failure: { kind: "unreachable", status: null, message: "" } })),
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));

const fetchSpy = vi.fn(() => Promise.resolve(Response.json({ principal: {} })));

beforeEach(() => {
  sessionStorage.clear();
  push.mockClear();
  replace.mockClear();
  refresh.mockClear();
  fetchSpy.mockClear();
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const development = (over: Partial<AuthConfig> = {}): AuthConfig => ({
  mode: "development",
  development: true,
  environment: "development",
  issuer: null,
  client_id: null,
  authorization_endpoint: null,
  token_endpoint: null,
  scopes: [],
  development_accounts: ["viewer", "planner"],
  roles: [],
  ...over,
});

describe("the header on a public demo release", () => {
  async function shellOnRelease(over: Partial<AuthConfig>): Promise<void> {
    vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out", reason: "no-session", markedSignedOut: true } as never);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: development(over) });
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: false, failure: { kind: "unavailable" } } as never);
    render(await AppShell({ children: <p>page</p> }));
  }

  it("offers Explore the demo first, and it posts the visitor account", async () => {
    render(<DemoLanding account="viewer" others />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Explore the demo" })));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith("/api/auth/dev-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "viewer" }),
      signal: expect.any(AbortSignal),
    });
    // Already on the page asked for: refreshed in place, never navigated.
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
  });

  it("lists the other accounts in the persona list, saying what they really are", async () => {
    await shellOnRelease({ visitor_account: "viewer" });

    const options = within(screen.getByLabelText("Demo persona")).getAllByRole("option").map((option) => option.textContent);
    expect(options).toContain("Development Remediation Planner (Remediation planner)");
    expect(options.join("|")).not.toContain("Development Viewer");
    expect(document.body.textContent).not.toMatch(/ADG_ENVIRONMENT|ADG_DEV_AUTH_USERS/);
  });

  it("is closed, with no persona list and the closed wording, when the environment is not development", async () => {
    vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out", reason: "no-session", markedSignedOut: true } as never);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: development({ environment: "production" }) });
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: false, failure: { kind: "unavailable" } } as never);
    render(await AppShell({ children: <SignedOutNoticeView facts={{ kind: "signed-out", expired: false, detail: null }} /> }));

    expect(screen.queryByLabelText("Demo persona")).toBeNull();
    expect(screen.getByText("Not signed in")).toBeInTheDocument();
    expect(screen.getAllByRole("alert").map((a) => a.textContent).join(" ")).toContain("Development authentication.");
    expect(screen.getByText(/Sign-in is not offered here/)).toBeInTheDocument();
    expect(screen.queryByText(/Choose a demo persona in the header/)).toBeNull();
  });

  it("LT-1: on a viewer-only release the header has no persona list at all", async () => {
    await shellOnRelease({ visitor_account: "viewer", development_accounts: ["viewer"] });

    expect(screen.queryByLabelText("Demo persona")).toBeNull();
    expect(screen.getByText("Not signed in")).toBeInTheDocument();
  });

  it("lists every account when there is no visitor account, and says nothing of a demo", async () => {
    await shellOnRelease({ visitor_account: null });

    expect(within(screen.getByLabelText("Demo persona")).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Choose a demo persona",
      "Development Viewer (Viewer)",
      "Development Remediation Planner (Remediation planner)",
    ]);
    expect(document.body.textContent).not.toContain("Explore the demo");
  });
});

describe("Start over", () => {
  it("clears the recent list first, signs in as the visitor, then refreshes", async () => {
    recordRecent(sessionStorage, recentOwner("dev:viewer"), { kind: "server", key: "fs01", label: "FS01" }, Date.now());
    let storedAtRequest: string | null | undefined;
    fetchSpy.mockImplementation(() => {
      storedAtRequest = sessionStorage.getItem(RECENT_STORAGE_KEY);
      return Promise.resolve(Response.json({ principal: {} }));
    });
    render(<StartOverButton account="viewer" />);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start over" })));

    expect(storedAtRequest).toBeNull();
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/auth/dev-login",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ username: "viewer" }) }),
    );
    expect(push).toHaveBeenCalledWith("/");
    expect(refresh).toHaveBeenCalled();
  });

  it("keeps the current session and says why when the sign-in is refused", async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        // The relay's envelope (B17, C5): detail for the screen, error for the machine.
        Response.json(
          {
            detail: "No development account named 'viewer'.",
            error: {
              code: "not_found",
              message: "The requested resource was not found.",
              request_id: "r1",
            },
          },
          { status: 404 },
        ),
      ),
    );
    render(<StartOverButton account="viewer" />);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start over" })));

    expect(screen.getByRole("alert")).toHaveTextContent("No development account");
    expect(push).not.toHaveBeenCalled();
  });
});

describe("the shell", () => {
  async function shell(config: AuthConfig): Promise<void> {
    vi.mocked(currentViewer).mockResolvedValue({
      status: "signed-in",
      principal: { subject: "dev:viewer", display_name: "Demo Viewer", roles: ["viewer"], capabilities: [] },
    } as never);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: config });
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: false, failure: { kind: "unavailable" } } as never);
    render(await AppShell({ children: <p>page</p> }));
  }

  it("offers Start over beside Sign out on a release", async () => {
    await shell(development({ visitor_account: "viewer" }));
    expect(screen.getByRole("button", { name: "Start over" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
  });

  it("offers no Start over elsewhere", async () => {
    await shell(development());
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
  });
});

const REASON = "This public demo is read-only (LIVE_READ_ONLY): nothing a visitor does is stored.";
const releasePolicy: DemoPolicyEntry[] = [
  { method: "POST", path: "/api/v1/simulations", operation: "store a simulation", treatment: "unavailable", reason: REASON },
  {
    method: "POST",
    path: "/api/v1/simulations/{simulation_id}/evaluations",
    operation: "re-run a simulation",
    treatment: "unavailable",
    reason: REASON,
  },
  { method: "POST", path: "/api/v1/simulations/preview", operation: "preview a simulation", treatment: "supported", reason: "x" },
];

describe("simulation write controls on a release", () => {
  it("reads the refusal from the demo policy, and only for an unavailable route", () => {
    expect(demoRefusal(releasePolicy, STORE_ROUTE)).toBe(REASON);
    expect(demoRefusal(releasePolicy, RERUN_ROUTE)).toBe(REASON);
    expect(demoRefusal(releasePolicy, ["POST", "/api/v1/simulations/preview"])).toBeNull();
    expect(demoRefusal(undefined, STORE_ROUTE)).toBeNull();
    expect(demoRefusal([], STORE_ROUTE)).toBeNull();
  });

  it("disables Run this proposal again with the reason", async () => {
    render(<SimulationRerun simulationId="s1" name="n" stale={false} refused={REASON} />);

    const button = screen.getByRole("button", { name: "Run this proposal again" });
    expect(button).toBeDisabled();
    expect(screen.getByText(REASON)).toBeInTheDocument();
    await act(async () => fireEvent.click(button));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps Run this proposal again enabled without a refusal", () => {
    render(<SimulationRerun simulationId="s1" name="n" stale={false} />);
    expect(screen.getByRole("button", { name: "Run this proposal again" })).toBeEnabled();
  });

  it("previews, then disables Save this proposal with the reason", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(Response.json(simReport())));
    render(<SimulationEditor seed={null} vocabulary={null} storeRefused={REASON} />);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Evaluate this proposal" })));
    expect(fetchSpy).toHaveBeenCalledWith("/api/simulations/preview", expect.anything());
    const card = screen.getByRole("heading", { name: "Save this proposal" }).closest("div") as HTMLElement;
    fireEvent.change(within(card).getByLabelText("Name"), { target: { value: "CHG-1" } });

    expect(within(card).getByRole("button", { name: "Save this proposal" })).toBeDisabled();
    expect(within(card).getByText(REASON)).toBeInTheDocument();
  });
});

describe("the landing page of a public demo", () => {
  it("offers one action, Explore the demo, and states what the demo is", async () => {
    const { default: Overview } = await import("@/app/page");
    vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out", reason: "none", detail: null } as never);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: development({ visitor_account: "viewer" }) });
    render(await Overview({ searchParams: Promise.resolve({}) }));

    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Explore the demo" })).toBeInTheDocument();
    expect(screen.getByText(/read-only tour of a fictional organization/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/presentation|ADG_|persona/i);
  });

  it("offers no landing action when development sign-in is reported but the environment is not development", async () => {
    const { default: Overview } = await import("@/app/page");
    vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out", reason: "none", detail: null } as never);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({
      ok: true,
      data: development({ visitor_account: "viewer", environment: "production" }),
    });
    render(await Overview({ searchParams: Promise.resolve({}) }));

    expect(screen.queryByRole("button", { name: "Explore the demo" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Sign in to view the overview" })).toBeInTheDocument();
  });

  it("is the plain sign-in notice when there is no visitor account", async () => {
    const { default: Overview } = await import("@/app/page");
    vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out", reason: "none", detail: null } as never);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: development() });
    render(await Overview({ searchParams: Promise.resolve({}) }));

    expect(screen.getByRole("heading", { name: "Sign in to view the overview" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Explore the demo" })).toBeNull();
  });
});

describe("signed out on a deep link of a public demo", () => {
  const notice = { kind: "signed-out", expired: false, detail: null } as const;

  async function deepLink(path: string, config: AuthConfig): Promise<void> {
    window.history.pushState({}, "", path);
    vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out", reason: "no-session", markedSignedOut: true } as never);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: config });
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: false, failure: { kind: "unavailable" } } as never);
    render(await AppShell({ children: <SignedOutNoticeView facts={notice} noun="this page" /> }));
  }

  afterEach(() => window.history.pushState({}, "", "/"));

  const viewerOnly = () => development({ visitor_account: "viewer", development_accounts: ["viewer"] });

  it("the notice says what the demo is and offers Explore the demo, not a persona that is not there", async () => {
    await deepLink("/risks/finding/abc", viewerOnly());

    const card = document.querySelector(".card.signed-out") as HTMLElement;
    expect(within(card).getByText("This is a read-only demo of synthetic data. Explore the demo signs you in as Demo Viewer.")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Explore the demo" })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Choose a demo persona|Choose an account/);
    expect(screen.getAllByRole("button", { name: "Explore the demo" })).toHaveLength(2);
  });

  it.each(["notice", "header"])("one click on the %s button signs in as the visitor and stays on the page, filters included", async (where) => {
    await deepLink("/risks?severity=critical&sort=-severity#row-3", viewerOnly());
    const inNotice = within(document.querySelector(".card.signed-out") as HTMLElement).getByRole("button", { name: "Explore the demo" });
    const inHeader = within(document.querySelector(".shell-header") as HTMLElement).getByRole("button", { name: "Explore the demo" });

    await act(async () => fireEvent.click(where === "notice" ? inNotice : inHeader));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith("/api/auth/dev-login", expect.objectContaining({ body: JSON.stringify({ username: "viewer" }) }));
    // The address already says where to be, filters included: no navigation that could double or drop the fragment.
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe("/risks?severity=critical&sort=-severity#row-3");
    expect(refresh).toHaveBeenCalled();
  });

  it.each(["/login", "/api/adg/auth/me", "/health/ready", "/risks/%252e%252e/x", "/risks/%2f%2fevil.example"])(
    "a page that is not a plain ADG page returns to the Overview: %s",
    async (path) => {
      window.history.pushState({}, "", path);
      render(<VisitorEntry account="viewer" />);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Explore the demo" })));
      expect(replace).toHaveBeenCalledWith("/");
      expect(push).not.toHaveBeenCalled();
    },
  );

  it("a refused sign-in stays on the page and says why", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(Response.json({ detail: "Sign-in refused." }, { status: 403 })));
    await deepLink("/risks", viewerOnly());
    const card = document.querySelector(".card.signed-out") as HTMLElement;
    await act(async () => fireEvent.click(within(card).getByRole("button", { name: "Explore the demo" })));
    expect(within(card).getByRole("alert")).toHaveTextContent("The demo could not open. Choose Explore the demo to try again.");
    expect(within(card).getByText("Sign-in refused.")).toHaveClass("muted");
    expect(push).not.toHaveBeenCalled();
  });

  it("with no visitor account nothing changes: the persona wording, no demo button or demo text", async () => {
    await deepLink("/risks", development({ visitor_account: null }));
    expect(screen.getByText("Choose a demo persona in the header to sign in.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Explore the demo" })).toBeNull();
    expect(document.body.textContent).not.toContain("read-only demo of synthetic data");
  });

  it("a deployment that reports development but is not named development offers no demo entry, in the header or the notice", async () => {
    await deepLink("/risks", development({ environment: "production", visitor_account: "viewer", development_accounts: ["viewer"] }));

    expect(screen.getByText(/Sign-in is not offered here/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Explore the demo" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/Explore the demo|read-only demo of synthetic data|Demo Viewer/);
  });

  it("enterprise mode never shows the demo button or demo text, even if a visitor account were named", async () => {
    await deepLink(
      "/risks",
      development({
        mode: "oidc",
        development: false,
        development_accounts: [],
        visitor_account: "viewer",
        issuer: "https://idp.example",
        client_id: "adg",
      }),
    );
    expect(screen.getByText("Use Sign in in the header to continue with your organization account.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Explore the demo" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/Explore the demo|read-only demo of synthetic data|Demo Viewer/);
  });
});
