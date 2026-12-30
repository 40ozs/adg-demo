// @vitest-environment jsdom
/**
 * The one collection notice on the pages that had none, and the one rule that keeps it out of a demo, whose collection
 * health is "failed" by design. (Alerts has its own cases in alerts-page.test.tsx.)
 */

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/" }));
vi.mock("@/lib/api/adg", () => ({
  fetchRuntime: vi.fn(),
  fetchDemoInfo: vi.fn(),
  fetchCollectionStatus: vi.fn(),
  fetchReviewerQueue: vi.fn(),
  compareInstants: vi.fn(),
}));
vi.mock("@/components/lists/PrincipalsList", () => ({ PrincipalsList: () => null }));
vi.mock("@/components/lists/ChangesList", () => ({ ChangesList: () => null }));
vi.mock("@/components/lists/GovernanceLists", () => ({ CampaignsList: () => null, SimulationsList: () => null }));
vi.mock("@/components/GlobalSearch", () => ({ GlobalSearch: () => null }));
vi.mock("@/components/AccessComposer", () => ({ AccessComposer: () => null }));

import * as adg from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import AccessPage from "@/app/access/page";
import ChangesPage from "@/app/changes/page";
import ComparePage from "@/app/changes/compare/page";
import GovernancePage from "@/app/governance/page";
import GroupsPage from "@/app/identities/groups/page";
import IdentitiesPage from "@/app/identities/page";
import UsersPage from "@/app/identities/users/page";
import SimulationsPage from "@/app/simulations/page";

const FAILED = { health: "failed", summary: "FS02 failed its last run.", concerns: [], collectors: [] };
const HEALTHY = { health: "healthy", summary: "Current.", concerns: [], collectors: [] };
const OLD = {
  ...HEALTHY,
  age: { old: 1, scopes: 3, maxDays: 7, oldest: { collector: "ntfs", target: "FS01", at: "2026-03-04T02:00:00Z" } },
};

/** The headline of any collection caveat. */
const NOTICE = /^(Collection|Part of the estate|Nothing has been collected)/;

const PAGES = [
  ["Users", () => UsersPage()],
  ["Groups", () => GroupsPage()],
  ["Changes", () => ChangesPage({ searchParams: Promise.resolve({}) })],
  ["Compare (the prompt)", () => ComparePage({ searchParams: Promise.resolve({}) })],
  ["Identities", () => IdentitiesPage()],
  ["Access (no question yet)", () => AccessPage({ searchParams: Promise.resolve({}) })],
  ["Access reviews", () => GovernancePage()],
  ["What-if proposals", () => SimulationsPage()],
] as const;

function stub(mode: "demo" | "production", status: unknown) {
  vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: true, data: { runtime_mode: mode } } as never);
  vi.mocked(adg.fetchDemoInfo).mockResolvedValue({ ok: false, failure: { kind: "unreachable", status: null, message: "" } } as never);
  vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: true, data: status } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(adg.fetchReviewerQueue).mockResolvedValue({ ok: true, data: { entries: [], total_pending: 0, overdue_campaigns: 0 } } as never);
  vi.mocked(currentViewer).mockResolvedValue({
    status: "signed-in",
    session: { accessToken: "token", expiresAt: "2099-01-01T00:00:00Z" },
    principal: { capabilities: ["identities:read", "changes:read"] },
  } as never);
});

describe.each(PAGES)("%s", (_name, open) => {
  it("shows a failed collection outside a demo, so an empty list is not read as an answer", async () => {
    stub("production", FAILED);
    render(await open());

    expect(screen.getByRole("heading", { name: "Part of the estate is unobserved" })).toBeInTheDocument();
  });

  it("says when a healthy collection is old", async () => {
    stub("production", OLD);
    render(await open());

    expect(screen.getByRole("heading", { name: "Collection is old" })).toBeInTheDocument();
  });

  it("says the status could not be read when the read failed, so an empty list is not interpreted", async () => {
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: true, data: { runtime_mode: "production" } } as never);
    vi.mocked(adg.fetchDemoInfo).mockResolvedValue({ ok: false, failure: { kind: "unreachable", status: null, message: "" } } as never);
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: false, failure: { kind: "unreachable", status: null, message: "x" } } as never);
    render(await open());

    expect(screen.getByRole("heading", { name: "Collection status could not be read" })).toBeInTheDocument();
    expect(screen.getByText(/an empty list cannot be interpreted/)).toBeInTheDocument();
  });

  it("says nothing extra when the account may not read collection: the page's own refusal speaks", async () => {
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: true, data: { runtime_mode: "production" } } as never);
    vi.mocked(adg.fetchDemoInfo).mockResolvedValue({ ok: false, failure: { kind: "unreachable", status: null, message: "" } } as never);
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: false, failure: { kind: "forbidden", status: 403, message: "no" } } as never);
    render(await open());

    expect(screen.queryByRole("heading", { name: NOTICE })).not.toBeInTheDocument();
  });

  it("shows nothing in a demo, and does not read collection", async () => {
    stub("demo", FAILED);
    render(await open());

    expect(screen.queryByRole("heading", { name: "Part of the estate is unobserved" })).not.toBeInTheDocument();
    expect(adg.fetchCollectionStatus).not.toHaveBeenCalled();
  });

  it("shows nothing when collection is healthy and recent", async () => {
    stub("production", HEALTHY);
    render(await open());

    expect(screen.queryByRole("heading", { name: NOTICE })).not.toBeInTheDocument();
  });
});
