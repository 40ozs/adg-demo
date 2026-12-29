// @vitest-environment jsdom
/**
 * EBM PR-02 (ADG-G8): demo reporting windows end at the dataset's declared clock.
 *
 * The Genesee Press dataset is frozen: its C3 clock (`dataset.clock.as_of`) is
 * 2026-10-01T12:00Z, and its changes end there. A window that ends at real time loses the
 * last of them once it is older than the window: the 90-day window from 2026-12-30T12:00Z
 * on. Every test here runs on a fixed clock, before, at and after that boundary, in a demo
 * and in production, so nothing depends on the day the suite runs.
 */

import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiResult } from "@/lib/api/client";
import type {
  ChangeComparisonResponse,
  ChangeSummaryResponse,
  ChangesResponse,
  CollectionStatus,
  RuntimeInfo,
} from "@/lib/contracts";
import type { EbmRuntimeInfo } from "@/lib/ebm-contracts.generated";

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
  useLinkStatus: () => ({ pending: false }),
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
vi.mock("@/lib/api/adg", () => ({
  fetchRuntime: vi.fn(),
  fetchDemoInfo: vi.fn(),
  fetchChanges: vi.fn(),
  fetchChangeSummary: vi.fn(),
  fetchChangeTimeline: vi.fn(),
  fetchCollectionStatus: vi.fn(),
  compareInstants: vi.fn(),
}));

import * as adg from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import { fetchReportingClock, reportingClock, windowEnding } from "@/lib/reporting-clock";
import ChangesPage from "@/app/changes/page";
import ComparePage from "@/app/changes/compare/page";
import OverviewPage from "@/app/page";
import { mockApi } from "./list-support";

const ok = <T,>(data: T): ApiResult<T> => ({ ok: true, data });
const unreachable = <T,>(): ApiResult<T> => ({
  ok: false,
  failure: { kind: "unreachable", status: null, message: "The API did not answer." },
});

/** The dataset's declared clock and so its newest change (vendored manifest clock.as_of). */
const AS_OF = "2026-10-01T12:00:00.000Z";
const WORDED = "1 October 2026 at 12:00 UTC";

/** Before, at and after the 90-day boundary (AS_OF + 90 days = 2026-12-30T12:00Z). */
const BEFORE = "2026-12-29T12:00:00.000Z";
const AT = "2026-12-30T12:00:00.000Z";
const AFTER = "2026-12-31T12:00:00.000Z";

const DEMO: RuntimeInfo = {
  runtime_mode: "demo",
  data_source: "synthetic",
  synthetic: true,
  dataset: null,
  notice: null,
};
const PRODUCTION: RuntimeInfo = {
  runtime_mode: "production",
  data_source: "collectors",
  synthetic: false,
  dataset: null,
  notice: null,
};

function c3(clock: { anchor: string; as_of: string | null } | null): ApiResult<EbmRuntimeInfo> {
  return ok({
    contract: "ebm.runtime-info/1",
    dataset: clock === null ? null : { clock },
  } as unknown as EbmRuntimeInfo);
}
const GENESEE = c3({ anchor: "2026-10-01T00:00:00Z", as_of: "2026-10-01T12:00:00Z" });

const VIEWER = {
  status: "signed-in" as const,
  session: { accessToken: "token", expiresAt: "2099-01-01T00:00:00Z", mode: "development" as const },
  principal: {
    subject: "ada",
    display_name: "Ada",
    email: null,
    source: "development" as const,
    development: true,
    roles: ["auditor"],
    capabilities: ["changes:read"],
    inactive_roles: [],
    unrecognized_roles: [],
    expires_at: null,
  },
};

const SUMMARY: ChangeSummaryResponse = {
  window_from: "2026-07-03T12:00:00Z",
  window_to: "2026-10-01T12:00:00Z",
  total: 0,
  returned: 0,
  excluded: 0,
  highest_severity: null,
  reconstructed: 0,
  truncated: false,
  by_action: {},
  by_significance: {},
  by_severity: {},
  by_kind: {},
};
const EMPTY_FEED: ChangesResponse = {
  filters: {
    window_from: SUMMARY.window_from,
    window_to: SUMMARY.window_to,
    scope_target: null,
    scope_key: null,
    kinds: null,
    actions: ["added", "modified", "removed"],
    significance: ["security", "undetermined"],
    min_severity: "info",
  },
  changes: [],
  edits: [],
  page: { limit: 50, has_more: false, next_cursor: null, total: null },
  scanned: 0,
  scan_exhausted: false,
};
const HEALTHY: CollectionStatus = { health: "healthy", summary: "Current.", concerns: [], collectors: [] };

function stub(runtime: RuntimeInfo, info: ApiResult<EbmRuntimeInfo> = GENESEE) {
  vi.mocked(currentViewer).mockResolvedValue(VIEWER as never);
  vi.mocked(adg.fetchRuntime).mockResolvedValue(ok(runtime));
  vi.mocked(adg.fetchDemoInfo).mockResolvedValue(info);
  vi.mocked(adg.fetchChanges).mockResolvedValue(ok(EMPTY_FEED));
  vi.mocked(adg.fetchChangeSummary).mockResolvedValue(ok(SUMMARY));
  vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok(HEALTHY));
}

/** The window the page asked the API for. */
function requested(fn: typeof adg.fetchChanges | typeof adg.fetchChangeSummary) {
  const query = vi.mocked(fn).mock.calls[0]?.[1] as { from: string; to: string };
  return { from: query.from, to: query.to };
}

function daysBefore(iso: string, days: number): string {
  return new Date(Date.parse(iso) - days * 86_400_000).toISOString();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the failure boundary, on real time", () => {
  it("a 90-day window ending at real time keeps the dataset's last change until 2026-12-30T12:00Z, then loses it", () => {
    const contains = (now: string) => {
      const { from, to } = windowEnding(new Date(now), 90);
      return from <= AS_OF && AS_OF <= to;
    };
    expect(contains(BEFORE)).toBe(true);
    expect(windowEnding(new Date(AT), 90).from).toBe(AS_OF);
    expect(contains(AFTER)).toBe(false);
  });
});

describe("reportingClock: what C3 declares", () => {
  it.each([BEFORE, AT, AFTER])("a demo of the canonical dataset ends at its clock on %s", (today) => {
    const clock = reportingClock(GENESEE, new Date(today));
    expect(clock.now.toISOString()).toBe(AS_OF);
    expect(clock.reference).toBe(WORDED);
  });

  it("falls back to the clock anchor only when as_of is null", () => {
    const clock = reportingClock(c3({ anchor: "2026-10-01T00:00:00Z", as_of: null }), new Date(AFTER));
    expect(clock.now.toISOString()).toBe("2026-10-01T00:00:00.000Z");
  });

  it.each([
    ["no dataset provenance (the reference estate)", c3(null)],
    ["an API that does not answer", unreachable<EbmRuntimeInfo>()],
    ["an unreadable clock", c3({ anchor: "not a date", as_of: null })],
    ["no document at all", null],
  ])("keeps real time for %s", (_, info) => {
    const clock = reportingClock(info, new Date(AFTER));
    expect(clock).toEqual({ now: new Date(AFTER), reference: null, basis: "none" });
  });
});

describe("fetchReportingClock: production keeps real time", () => {
  it.each([BEFORE, AT, AFTER])("production on %s: real time, and no C3 read", async (today) => {
    vi.mocked(adg.fetchDemoInfo).mockResolvedValue(GENESEE);
    const clock = await fetchReportingClock(Promise.resolve(ok(PRODUCTION)), new Date(today));
    expect(clock).toEqual({ now: new Date(today), reference: null, basis: "none" });
    expect(adg.fetchDemoInfo).not.toHaveBeenCalled();
  });

  it("an unanswered /runtime is treated as real time", async () => {
    const clock = await fetchReportingClock(Promise.resolve(unreachable()), new Date(AFTER));
    expect(clock.reference).toBeNull();
    expect(adg.fetchDemoInfo).not.toHaveBeenCalled();
  });

  it("a demo reads its C3 clock", async () => {
    vi.mocked(adg.fetchDemoInfo).mockResolvedValue(GENESEE);
    const clock = await fetchReportingClock(Promise.resolve(ok(DEMO)), new Date(AFTER));
    expect(clock.now.toISOString()).toBe(AS_OF);
  });
});

describe("Changes page default windows", () => {
  // The page renders the frame; the list asks the API from the browser, through the proxy, so the window it asks for is
  // read from those requests (the list's filters echo back as the server's `filters`, which is what the counts strip uses).
  const CHANGES = "/api/v1/changes";
  const SUMMARY_PATH = "/api/v1/changes/summary";
  const asked = (api: { calls: { path: string; params: URLSearchParams }[] }, path: string) => {
    const call = api.calls.filter((c) => c.path === path).at(-1);
    return { from: call?.params.get("from"), to: call?.params.get("to") };
  };

  async function openChanges(days: string | null = null) {
    window.history.replaceState(null, "", days === null ? "/changes" : `/changes#days=${days}`);
    const api = mockApi((call) => {
      if (call.path === SUMMARY_PATH) return { ...SUMMARY, window_from: call.params.get("from"), window_to: call.params.get("to") };
      return { ...EMPTY_FEED, filters: { ...EMPTY_FEED.filters, window_from: call.params.get("from"), window_to: call.params.get("to") } };
    });
    render(await ChangesPage({ searchParams: Promise.resolve({}) }));
    await screen.findByText(/No changes match/);
    await waitFor(() => expect(api.calls.some((c) => c.path === SUMMARY_PATH)).toBe(true));
    return api;
  }

  it.each([BEFORE, AT, AFTER])("demo on %s: every window ends at the reference time and says so", async (today) => {
    vi.setSystemTime(new Date(today));
    stub(DEMO);
    const api = await openChanges("90");
    expect(asked(api, CHANGES)).toEqual({ from: daysBefore(AS_OF, 90), to: AS_OF });
    expect(asked(api, SUMMARY_PATH)).toEqual({ from: daysBefore(AS_OF, 90), to: AS_OF });
    expect(screen.getByText(/Demo data: windows end at the synthetic dataset/)).toHaveTextContent(
      `Demo data: windows end at the synthetic dataset’s reference time, ${WORDED}, not today.`,
    );
  });

  it("demo: the 7-day default ends at the reference time too", async () => {
    vi.setSystemTime(new Date(AFTER));
    stub(DEMO);
    const api = await openChanges();
    expect(asked(api, CHANGES)).toEqual({ from: daysBefore(AS_OF, 7), to: AS_OF });
  });

  it.each([BEFORE, AT, AFTER])("production on %s: the window ends now, with no notice", async (today) => {
    vi.setSystemTime(new Date(today));
    stub(PRODUCTION);
    const api = await openChanges("90");
    expect(asked(api, CHANGES)).toEqual({ from: daysBefore(today, 90), to: today });
    expect(screen.queryByText(/reference time/)).not.toBeInTheDocument();
    expect(adg.fetchDemoInfo).not.toHaveBeenCalled();
  });

  it("a demo without a declared clock keeps real time and claims no reference time", async () => {
    vi.setSystemTime(new Date(AFTER));
    stub(DEMO, c3(null));
    const api = await openChanges("90");
    expect(asked(api, CHANGES)).toEqual({ from: daysBefore(AFTER, 90), to: AFTER });
    expect(screen.queryByText(/reference time/)).not.toBeInTheDocument();
  });

  it("an empty answer in the anchored window is still shown as empty, not filled or hidden", async () => {
    vi.setSystemTime(new Date(AFTER));
    stub(DEMO);
    await openChanges("90");
    expect(screen.getByText(/No changes match/)).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Summary" })).toHaveTextContent("0 changes recorded, 0 shown.");
  });
});

describe("Overview recent changes", () => {
  async function openOverview() {
    const page = await OverviewPage({ searchParams: Promise.resolve({}) });
    await act(async () => {
      render(page);
    });
  }

  it.each([BEFORE, AT, AFTER])("demo on %s: the 7-day window ends at the reference time and says so", async (today) => {
    vi.setSystemTime(new Date(today));
    stub(DEMO);
    await openOverview();
    expect(requested(adg.fetchChangeSummary)).toEqual({ from: daysBefore(AS_OF, 7), to: AS_OF });
    expect(requested(adg.fetchChanges)).toEqual({ from: daysBefore(AS_OF, 7), to: AS_OF });
    expect(screen.getByRole("region", { name: "Recent changes" })).toHaveTextContent(WORDED);
  });

  it.each([BEFORE, AT, AFTER])("production on %s: the window ends now, with no notice", async (today) => {
    vi.setSystemTime(new Date(today));
    stub(PRODUCTION);
    await openOverview();
    expect(requested(adg.fetchChangeSummary)).toEqual({ from: daysBefore(today, 7), to: today });
    expect(screen.getByRole("region", { name: "Recent changes" })).not.toHaveTextContent(/reference time/);
    expect(adg.fetchDemoInfo).not.toHaveBeenCalled();
  });

  it("demo: an empty anchored window keeps the empty state", async () => {
    vi.setSystemTime(new Date(AFTER));
    stub(DEMO);
    await openOverview();
    const region = screen.getByRole("region", { name: "Recent changes" });
    expect(within(region).getByRole("status")).toHaveTextContent("No changes in the last 7 days");
  });
});

describe("explicit date selections are the reader's, in a demo too", () => {
  it("Compare sends the instants it was given, after the boundary", async () => {
    vi.setSystemTime(new Date(AFTER));
    stub(DEMO);
    vi.mocked(adg.compareInstants).mockResolvedValue(unreachable<ChangeComparisonResponse>());
    render(
      await ComparePage({
        searchParams: Promise.resolve({ from: "2026-09-01T00:00:00Z", to: "2026-10-01T12:00:00Z" }),
      }),
    );
    expect(vi.mocked(adg.compareInstants).mock.calls[0]?.[1]).toMatchObject({
      from: "2026-09-01T00:00:00Z",
      to: "2026-10-01T12:00:00Z",
    });
  });

  it("one object's history reads its whole timeline, with no window", async () => {
    vi.setSystemTime(new Date(AFTER));
    stub(DEMO);
    const page = await ChangesPage({ searchParams: Promise.resolve({ kind: "ntfs_ace", key: "k" }) });
    expect(page.props).toMatchObject({ kind: "ntfs_ace", objectKey: "k" });
    expect(adg.fetchChanges).not.toHaveBeenCalled();
    expect(adg.fetchDemoInfo).not.toHaveBeenCalled();
  });
});
