// @vitest-environment jsdom
/**
 * Lane F6 (R-FULL review): R-1 sort only over a complete response, R-2 return to a nested list, R-5 the Changes strip
 * under a search, R-6 and R-11 the search page, R-10 the refusal notice in the page's own words. (R-4 is
 * rfull-refusal-edge.test.tsx.)
 */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Breadcrumbs } from "@/components/Breadcrumbs";
import { ChangeSummaryStrip } from "@/components/Changes";
import { ReachPanel } from "@/components/Governance";
import { DeltaTable } from "@/components/Simulation";
import { StoredResultPanel } from "@/components/SimulationDetail";
import { ChangesList } from "@/components/lists/ChangesList";
import { ReachList } from "@/components/lists/AccessLists";
import { rememberedFragment, rememberFragment } from "@/lib/list-return";
import { serverHref } from "@/lib/resources";
import type { ChangeSummaryResponse, ItemContextResponse } from "@/lib/contracts";
import type { ReportingClock } from "@/lib/clock";
import { principal, rights } from "./factories";
import { envelope, mockApi } from "./list-support";
import { simDelta, simReport } from "./simulation-factories";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

/** A sort control in a header: present only when the table holds a response it may sort in the browser. */
const sortButtons = () => document.querySelectorAll("th button").length;

/* ------------------------------------------------------------------------------------------------- R-1 */

const route = (n: number) => ({ principal: principal({ key: `g${String(n)}`, display_name: `Group ${String(n)}` }), depth: n, chain: [], rights: rights(), layer: "ntfs", inherited: false });
const context = (truncated: boolean) =>
  ({
    reach: { available: true, unavailable_reason: null, direct_paths: 0, group_paths: 2, routes: [route(1), route(2)], removals: [], removing_reviewed_entries_leaves_access: false, truncated },
  }) as unknown as ItemContextResponse;

describe("R-1: no browser sort over a truncated response", () => {
  it("reach routes", () => {
    const { unmount } = render(<ReachPanel context={context(false)} />);
    expect(sortButtons()).toBeGreaterThan(0);
    unmount();
    render(<ReachPanel context={context(true)} />);
    expect(sortButtons()).toBe(0);
  });

  it("simulation deltas, live", () => {
    const { unmount } = render(<DeltaTable report={simReport({ deltas: [simDelta(), simDelta()], complete: true })} />);
    expect(sortButtons()).toBeGreaterThan(0);
    unmount();
    render(<DeltaTable report={simReport({ deltas: [simDelta(), simDelta()], complete: false })} />);
    expect(sortButtons()).toBe(0);
  });

  it("simulation deltas, stored", () => {
    const stored = (complete: boolean) =>
      ({
        complete,
        inert: false,
        summary: null,
        deltas: ["a", "b"].map((k) => ({ subject_key: k, resource_key: "r", path: "p", rights_before: "0x1", rights_after: "0x0", direction: "narrowed", caveats: [], retained_path_count: 0 })),
        truncation: [],
      }) as never;
    const { unmount } = render(<StoredResultPanel report={stored(true)} computedAt="now" />);
    expect(sortButtons()).toBeGreaterThan(0);
    unmount();
    render(<StoredResultPanel report={stored(false)} computedAt="now" />);
    expect(sortButtons()).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------------- R-2 */

describe("R-2: a nested list is remembered under its path and its identifying query", () => {
  beforeEach(() => sessionStorage.clear());

  it("keeps two servers' share lists apart, and a crumb returns to the right one", () => {
    rememberFragment("/resources/server?key=fs01", "#sort=-name&page=2");
    rememberFragment("/resources/server?key=fs02", "#page=7");
    expect(rememberedFragment("/resources/server?key=fs01")).toBe("#sort=-name&page=2");
    expect(rememberedFragment("/resources/server?key=fs02")).toBe("#page=7");
    expect(rememberedFragment("/resources/server")).toBe("");
    render(<Breadcrumbs crumbs={[{ label: "fs01", href: "/resources/server?key=fs01", list: true }, { label: "Share", href: null }]} />);
    expect(screen.getByRole("link", { name: "fs01" })).toHaveAttribute("href", "/resources/server?key=fs01#sort=-name&page=2");
  });

  it("agrees on an encoded key whichever way it is spelled", () => {
    const href = serverHref("\\\\FS 01");
    rememberFragment(`${window.location.origin}${href}`, "#page=3");
    expect(rememberedFragment(href)).toBe("#page=3");
  });

  it("a campaign's item list is a plain path and works as before", () => {
    rememberFragment("/governance/campaigns/c1", "#status=pending");
    render(<Breadcrumbs crumbs={[{ label: "Campaign", href: "/governance/campaigns/c1", list: true }, { label: "Item", href: null }]} />);
    expect(screen.getByRole("link", { name: "Campaign" })).toHaveAttribute("href", "/governance/campaigns/c1#status=pending");
  });
});

/* ------------------------------------------------------------------------------------------------- R-5 */

const SUMMARY: ChangeSummaryResponse = {
  window_from: "2026-09-08T00:00:00.000Z",
  window_to: "2026-09-15T00:00:00.000Z",
  total: 120,
  returned: 80,
  excluded: 40,
  highest_severity: null,
  reconstructed: 0,
  truncated: false,
  by_action: {},
  by_significance: {},
  by_severity: {},
  by_kind: {},
};

const strip = () => screen.getByRole("region", { name: "Summary" }).querySelector("p")?.textContent ?? "";

describe("R-5: the Changes strip under a search", () => {
  it("says 'shown' without a search and 'counted before the search' with one", () => {
    const { unmount } = render(<ChangeSummaryStrip summary={SUMMARY} />);
    expect(strip()).toMatch(/120 changes recorded, 80 shown\./);
    unmount();
    render(<ChangeSummaryStrip summary={SUMMARY} searching />);
    expect(strip()).not.toMatch(/shown\./);
    expect(strip()).toMatch(/80 pass the filters \(counted before the search\)/);
  });

  it("the list passes its active search to the strip", async () => {
    window.history.replaceState(null, "", "/changes#q=payroll");
    const CLOCK: ReportingClock = { now: new Date("2026-09-15T00:00:00Z"), reference: "15 September 2026", basis: "dataset" };
    mockApi((call) =>
      call.path === "/api/v1/changes"
        ? {
            filters: { window_from: SUMMARY.window_from, window_to: SUMMARY.window_to, scope_target: null, scope_key: null, kinds: null, actions: [], significance: [], min_severity: "info" },
            changes: [],
            edits: [],
            page: { limit: 25, has_more: false, next_cursor: null, total: 0, total_kind: "exact", truncation: null },
            scanned: 0,
            scan_exhausted: false,
          }
        : SUMMARY,
    );
    render(<ChangesList clock={CLOCK} />);
    expect(await screen.findByText(/counted before the search/)).toBeInTheDocument();
    window.history.replaceState(null, "", "/");
  });
});

/* ------------------------------------------------------------------------------------------------- R-10 */

describe("R-10: the refusal notice uses the page's words", () => {
  it("names the Server field and the Sort menu, not server= and sort=key", async () => {
    window.history.replaceState(null, "", "/identities/principal#sort=access");
    mockApi(() =>
      envelope("sort_not_available", 422, [
        { field: "sort", issue: "candidate_limit", limit: "cap", cap: 5000, candidates: 9000, narrowing: ["a name key (sort=share, sort=server, sort=resource)", "server= (one file server)", "path_prefix= (a directory tree)", "something new"] },
      ]),
    );
    render(<ReachList principalKey="S-1-5-21-1-2-3-1104" subject="directory" />);
    const notice = await screen.findByText(/Sort not applied/, undefined, { timeout: 3000 }).catch(() => null);
    const text = (notice?.parentElement ?? document.body).textContent ?? "";
    expect(text).toMatch(/name one server in the Server field/);
    expect(text).toMatch(/give a directory in the Path prefix field/);
    expect(text).toMatch(/something new/);
    expect(text).not.toMatch(/server=|path_prefix=|sort=share/);
    window.history.replaceState(null, "", "/");
  });
});
