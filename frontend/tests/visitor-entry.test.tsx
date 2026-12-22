// @vitest-environment jsdom
/**
 * B12F T1 and T7 in the web tier: "Explore the demo" on a public demo release, "Start over",
 * and simulation write controls disabled with the demo policy's own reason.
 *
 * `fetch` is a spy throughout, so each test sees the one request a click makes.
 */

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { JSX } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import LoginPage from "@/app/login/page";
import { AppShell } from "@/components/AppShell";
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
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }), usePathname: () => "/" }));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock("@/lib/api/adg", () => ({ fetchAuthConfig: vi.fn(), fetchRuntime: vi.fn() }));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));

const fetchSpy = vi.fn(() => Promise.resolve(Response.json({ principal: {} })));

beforeEach(() => {
  sessionStorage.clear();
  push.mockClear();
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
  environment: "test",
  issuer: null,
  client_id: null,
  authorization_endpoint: null,
  token_endpoint: null,
  scopes: [],
  development_accounts: ["viewer", "planner"],
  roles: [],
  ...over,
});

async function loginPage(config: AuthConfig): Promise<JSX.Element> {
  vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: config });
  return LoginPage({ searchParams: Promise.resolve({}) });
}

describe("the login page on a public demo release", () => {
  it("offers Explore the demo first, and it posts the visitor account", async () => {
    render(await loginPage(development({ visitor_account: "viewer" })));

    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings.slice(0, 2)).toEqual(["Explore the demo", "Or view as a demo persona"]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Explore the demo" })));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith("/api/auth/dev-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "viewer" }),
    });
    expect(push).toHaveBeenCalledWith("/");
    expect(refresh).toHaveBeenCalled();
  });

  it("lists the other accounts as optional personas", async () => {
    render(await loginPage(development({ visitor_account: "viewer" })));

    expect(screen.getByRole("button", { name: "Sign in as planner" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in as viewer" })).toBeNull();
    expect(screen.getByText(/Personas are presentation only/)).toBeInTheDocument();
  });

  it("is today's page when there is no visitor account", async () => {
    const today = renderToString(await loginPage(development()));
    const withNull = renderToString(await loginPage(development({ visitor_account: null })));

    expect(withNull).toBe(today);
    expect(today).not.toContain("Explore the demo");
    expect(today).toContain("Development authentication");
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
