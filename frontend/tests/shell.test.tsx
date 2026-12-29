// @vitest-environment jsdom
/**
 * The shared shell (design §3): suite switcher, mode marker, data clock, search, theme; the sidebar with Alerts;
 * the viewer's capabilities supplied to the shared list; a trail on every page below Overview.
 */
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
let pathname = "/risks";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => pathname,
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
vi.mock("@/lib/api/adg", () => ({ fetchAuthConfig: vi.fn(), fetchRuntime: vi.fn(), fetchDemoInfo: vi.fn() }));

import { AppShell } from "@/components/AppShell";
import * as adg from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import type { ApiResult } from "@/lib/api/client";
import type { EbmRuntimeInfo } from "@/lib/ebm-contracts.generated";

const ok = <T,>(data: T, date?: string): ApiResult<T> => ({ ok: true, data, ...(date ? { date } : {}) });
const VIEWER = {
  status: "signed-in" as const,
  session: { accessToken: "t", expiresAt: "2099-01-01T00:00:00Z", mode: "development" as const },
  principal: {
    subject: "viewer",
    display_name: "Demo visitor",
    roles: ["viewer"],
    capabilities: ["risks:read", "alerts:read", "access:read", "changes:read", "search"],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(currentViewer).mockResolvedValue(VIEWER as never);
  vi.mocked(adg.fetchAuthConfig).mockResolvedValue(ok({ development: false, visitor_account: null } as never));
});

async function shell(runtime: object, demoInfo?: ApiResult<EbmRuntimeInfo>) {
  vi.mocked(adg.fetchRuntime).mockResolvedValue(ok(runtime as never, "Wed, 30 Dec 2026 12:00:00 GMT"));
  vi.mocked(adg.fetchDemoInfo).mockResolvedValue(demoInfo ?? (ok({ dataset: null } as never)));
  render(await AppShell({ children: <p>page body</p> }));
}

/** Suite, theme and the environment wording also sit at the top of the Menu panel (hidden from 768 px up, shown below it); these are the header's own. */
const header = () => within(document.querySelector(".shell-header") as HTMLElement);

describe("the header", () => {
  it("names the suite and this application first, and states the demo's data clock", async () => {
    await shell(
      { runtime_mode: "demo", data_source: "synthetic", synthetic: true, dataset: null, notice: null },
      ok({ dataset: { clock: { anchor: "2026-10-01T00:00:00Z", as_of: "2026-10-01T12:00:00Z" } } } as never),
    );
    expect(header().getByText("Suite")).toBeInTheDocument();
    expect(header().getByText("ADG · Access auditing and governance")).toBeInTheDocument();
    expect(screen.getByText("Data as of 2026-10-01 12:00 UTC")).toBeInTheDocument();
    expect(header().getByText("DEMO ENVIRONMENT")).toBeInTheDocument();
  });

  it("states the API's response time in a live deployment, and no demo read is made", async () => {
    await shell({ runtime_mode: "production", data_source: "collectors", synthetic: false, dataset: null, notice: null });
    expect(screen.getByText("API time 2026-12-30 12:00 UTC")).toBeInTheDocument();
    expect(adg.fetchDemoInfo).not.toHaveBeenCalled();
  });

  it("says so, in the persona area, when the auth config cannot be read and nobody is signed in", async () => {
    vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out", reason: "no-session" } as never);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: false, failure: { kind: "unreachable", message: "no route" } } as never);
    await shell({ runtime_mode: "production", data_source: "collectors", synthetic: false, dataset: null, notice: null });
    expect(screen.getByRole("alert")).toHaveTextContent("ADG cannot reach its API. Nobody can sign in until the API answers.");
    expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
  });

  it("offers the theme as System, Light, Dark", async () => {
    await shell({ runtime_mode: "production", data_source: "collectors", synthetic: false, dataset: null, notice: null });
    const options = within(header().getByRole("combobox", { name: "Theme" })).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["System", "Light", "Dark"]);
  });

  it("repeats Suite, theme and the full environment wording at the top of the Menu panel, for below 768 px", async () => {
    await shell({ runtime_mode: "demo", data_source: "synthetic", synthetic: true, dataset: null, notice: null });
    const extras = within(document.querySelector(".nav-extras") as HTMLElement);
    expect(extras.getByText("Suite")).toBeInTheDocument();
    expect(extras.getByRole("combobox", { name: "Theme" })).toBeInTheDocument();
    expect(extras.getByText(/Synthetic enterprise data/)).toBeInTheDocument();
  });
});

describe("the sidebar and the trail", () => {
  it("lists Alerts under Investigate, with Overview above the groups", async () => {
    await shell({ runtime_mode: "production", data_source: "collectors", synthetic: false, dataset: null, notice: null });
    const investigate = screen.getByRole("list", { name: "Investigate" });
    expect(within(investigate).getAllByRole("link").map((l) => l.textContent)).toEqual(["Findings", "Alerts", "Access", "Changes"]);
    expect(screen.getByRole("link", { name: "Alerts" })).toHaveAttribute("href", "/risks/alerts");
    expect(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: "Overview" })).toBeInTheDocument();
  });

  it("puts a breadcrumb above the page on every page below Overview", async () => {
    pathname = "/changes/compare";
    await shell({ runtime_mode: "production", data_source: "collectors", synthetic: false, dataset: null, notice: null });
    const trail = screen.getByRole("navigation", { name: "Location" });
    expect(within(trail).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Overview", "Changes", "Compare"]);
    expect(screen.getByText("page body")).toBeInTheDocument();
  });

  it("has no trail on Overview", async () => {
    pathname = "/";
    await shell({ runtime_mode: "production", data_source: "collectors", synthetic: false, dataset: null, notice: null });
    expect(screen.queryByRole("navigation", { name: "Location" })).toBeNull();
  });
});
