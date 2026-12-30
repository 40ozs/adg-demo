// @vitest-environment jsdom
/**
 * A page that shows the API's collection verdict must say so when the status could not be read, in the same words as the
 * pages that already did. A failed read used to show nothing, which looks the same as "healthy": the specific mistake the
 * state module exists to prevent. One reading per place: failed (warning), healthy (none), forbidden (none, the page's
 * own refusal speaks).
 */

import { render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiFailure, ApiResult, FailureKind } from "@/lib/api/client";
import type { AccessExplanationResponse } from "@/lib/derived";
import { principalDetail, resourceDetail, shareDetail } from "./factories";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
vi.mock("@/lib/api/adg", () => ({
  fetchCollectionStatus: vi.fn(),
  fetchCollectionCoverage: vi.fn(),
  fetchRuntime: vi.fn(),
  fetchPrincipalDetail: vi.fn(),
  fetchServer: vi.fn(),
  fetchShare: vi.fn(),
  fetchResource: vi.fn(),
  search: vi.fn(),
}));
vi.mock("@/lib/api/explain", () => ({ fetchAccessExplanation: vi.fn() }));
vi.mock("@/components/RecentlyViewed", () => ({ RecordRecentView: () => null, ForgetRecentView: () => null }));
vi.mock("@/components/GlobalSearch", () => ({ GlobalSearch: () => null }));
vi.mock("@/components/AccessComposer", () => ({ AccessComposer: () => null }));
vi.mock("@/components/lists/ResourceLists", () => ({
  ServersList: () => null,
  AllSharesList: () => null,
  DirectoriesList: () => null,
  ServerSharesList: () => null,
}));
vi.mock("@/components/lists/AccessLists", () => ({ ReachList: () => null }));

import * as adg from "@/lib/api/adg";
import * as explain from "@/lib/api/explain";
import { currentViewer } from "@/lib/auth/current";
import AccessExplanationPage from "@/app/access/explain/page";
import PrincipalLayout from "@/app/identities/principal/[key]/layout";
import PrincipalViewPage from "@/app/identities/principal/[key]/[[...view]]/page";
import DirectoriesPage from "@/app/resources/directories/page";
import DirectoryPage from "@/app/resources/directory/page";
import ResourcesPage from "@/app/resources/page";
import ServerPage from "@/app/resources/server/page";
import SharePage from "@/app/resources/share/page";
import SharesPage from "@/app/resources/shares/page";
import SearchPage from "@/app/search/page";

const ok = <T,>(data: T): ApiResult<T> => ({ ok: true, data });
const fail = (kind: FailureKind): ApiResult<never> => ({
  ok: false,
  failure: { kind, status: null, message: `The API said ${kind}.` } satisfies ApiFailure,
});

const CAPTURED = JSON.parse(
  readFileSync(resolve(process.cwd(), "../docs/contracts/v1/derived/examples/access-explanation.json"), "utf-8"),
) as AccessExplanationResponse;

const HEALTHY = { health: "healthy", summary: "Every collector completed.", concerns: [], collectors: [] };
const UNREAD = { name: "Collection status could not be read" };
const ANY_COLLECTION_CAVEAT = { name: /^(Collection|Part of the estate|Nothing has been collected)/ };

const PRINCIPAL = principalDetail({ key: "S-1-5-21-1-2-3-1104", display_name: "Jane Smith" });
const SEARCH_RESULT = {
  query: "fin",
  interpreted_as: "name",
  interpretation: "Read as a name.",
  limit_per_category: 10,
  identities: [],
  servers: [{ server_key: "fin01", name: "FIN01", dns_host_name: null }],
  shares: [],
  directories: [],
  truncated: [],
  match_counts: {
    identities: { match_count: 0, match_count_kind: "exact" },
    servers: { match_count: 1, match_count_kind: "exact" },
    shares: { match_count: 0, match_count_kind: "exact" },
    directories: { match_count: 0, match_count_kind: "exact" },
  },
  not_searched: [],
};
const SERVER = {
  key: "fs01",
  name: "FS01",
  dns_host_name: "fs01.corp.example.test",
  netbios_name: "FS01",
  computer_sid: null,
  domain_sid: null,
  is_domain_member: true,
  operating_system: null,
  share_count: 0,
  provenance: shareDetail().provenance,
};

const query = (values: Record<string, string>) => ({ searchParams: Promise.resolve(values) });
const principalRoute = (view?: string) =>
  Promise.resolve({ key: encodeURIComponent(PRINCIPAL.key), view: view === undefined ? undefined : [view] });

const PLACES = [
  ["Resources", () => ResourcesPage()],
  ["Shares", () => SharesPage()],
  ["Directories", () => DirectoriesPage()],
  ["a server", () => ServerPage(query({ key: "fs01" }))],
  ["a share", () => SharePage(query({ key: "fs01|finance" }))],
  ["a directory", () => DirectoryPage(query({ key: "\\\\host\\share\\dir" }))],
  ["Search", () => SearchPage({ searchParams: Promise.resolve({ q: "fin" }) })],
  ["an identity's header", async () => PrincipalLayout({ params: principalRoute(), children: null })],
  ["an identity's shares view", async () => PrincipalViewPage({ params: principalRoute("shares"), searchParams: Promise.resolve({}) })],
  [
    "an access explanation",
    () => AccessExplanationPage(query({ principal: CAPTURED.subject.sid, resource: CAPTURED.resource.key })),
  ],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(currentViewer).mockResolvedValue({
    status: "signed-in",
    session: { accessToken: "token", expiresAt: "2099-01-01T00:00:00Z" },
    principal: {
      subject: "ada",
      display_name: "Ada",
      email: null,
      source: "development",
      development: true,
      roles: ["auditor"],
      capabilities: ["identities:read", "resources:read", "access:read"],
      inactive_roles: [],
      unrecognized_roles: [],
      expires_at: null,
    },
  } as never);
  vi.mocked(adg.fetchCollectionCoverage).mockResolvedValue(fail("unreachable"));
  vi.mocked(adg.fetchRuntime).mockResolvedValue(fail("unreachable"));
  vi.mocked(adg.fetchPrincipalDetail).mockResolvedValue(ok(PRINCIPAL));
  vi.mocked(adg.fetchServer).mockResolvedValue(ok(SERVER) as never);
  vi.mocked(adg.fetchShare).mockResolvedValue(ok(shareDetail()));
  vi.mocked(adg.fetchResource).mockResolvedValue(ok(resourceDetail()));
  vi.mocked(adg.search).mockResolvedValue(ok(SEARCH_RESULT) as never);
  vi.mocked(explain.fetchAccessExplanation).mockResolvedValue(ok(CAPTURED));
});

describe.each(PLACES)("%s", (_name, open) => {
  const status = (result: unknown) => vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(result as never);

  it("says the collection status could not be read when that read failed", async () => {
    status(fail("unreachable"));
    render(await open());

    expect(adg.fetchCollectionStatus).toHaveBeenCalled();
    expect(screen.getAllByRole("heading", UNREAD).length).toBeGreaterThan(0);
  });

  it("shows no collection warning when the status is healthy", async () => {
    status(ok(HEALTHY));
    render(await open());

    expect(screen.queryByRole("heading", ANY_COLLECTION_CAVEAT)).not.toBeInTheDocument();
  });

  it("shows no collection warning when the account may not read the status", async () => {
    status(fail("forbidden"));
    render(await open());

    expect(screen.queryByRole("heading", ANY_COLLECTION_CAVEAT)).not.toBeInTheDocument();
  });
});

describe("an identity's shares view, header and panel together", () => {
  it("repeats the caveat in the panel as it always has, for a failed collection and for an unread status alike", async () => {
    const route = principalRoute("shares");
    const open = async () =>
      render(
        await PrincipalLayout({
          params: route,
          children: await PrincipalViewPage({ params: route, searchParams: Promise.resolve({}) }),
        }),
      );

    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(
      ok({ health: "failed", summary: "FS02 failed its last run.", concerns: [], collectors: [] }) as never,
    );
    const failed = await open();
    expect(screen.getAllByRole("heading", { name: "Part of the estate is unobserved" })).toHaveLength(2);
    failed.unmount();

    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(fail("unreachable") as never);
    await open();
    expect(screen.getAllByRole("heading", UNREAD)).toHaveLength(2);
  });
});
