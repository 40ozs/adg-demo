// @vitest-environment jsdom
/**
 * The risks page, from a stubbed API to the DOM.
 *
 * Its acceptance criteria are not about layout. They are the four things that keep an empty
 * report from reading as a clean estate, and the one that makes a finding checkable:
 *
 * * **an estate nobody has evaluated says so**, in the banner above the table, not in a
 *   tooltip — this is the single most dangerous sentence the product could accidentally say;
 * * **an incremental pass says its counts are not totals**, for the same reason;
 * * **the filter reports what it is hiding**, so a default view is not mistaken for a
 *   complete one;
 * * **a disabled rule is named**, because its silence is a decision rather than a result;
 * * **the evidence drawer shows the stored records**, not a rendering of them.
 *
 * The page is a React server component — an async function returning an element tree — so it
 * is awaited and rendered directly, with the API module stubbed at its boundary.
 */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiResult } from "@/lib/api/client";
import type {
  FindingDetailView,
  FindingSummaryView,
  FindingsResponse,
  RiskRulesResponse,
  RiskSummaryResponse,
} from "@/lib/contracts";

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    prefetch,
    ...rest
  }: {
    children: React.ReactNode;
    href: string;
    prefetch?: boolean;
  }) => (
    // Recorded, not dropped: a list of principal links must not prefetch every one.
    <a href={href} data-prefetch={prefetch === false ? "off" : undefined} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  }),
  usePathname: () => "/risks",
}));

vi.mock("@/lib/api/adg", () => ({
  fetchRiskSummary: vi.fn(),
  fetchRiskRules: vi.fn(),
  fetchCollectionStatus: vi.fn(),
  fetchFinding: vi.fn(),
  fetchRuntime: vi.fn(),
  fetchDemoInfo: vi.fn(),
}));

import * as adg from "@/lib/api/adg";
import { FindingDetail } from "@/components/Risks";
import { FindingsList } from "@/components/lists/FindingsList";
import FindingPage from "@/app/risks/finding/[key]/page";
import type { ReportingClock } from "@/lib/clock";
import { mockApi } from "./list-support";

const CLOCK: ReportingClock = { now: new Date("2026-09-15T00:00:00Z"), reference: null, basis: "dataset" };
import { currentViewer } from "@/lib/auth/current";
import RisksPage from "@/app/risks/page";
import { completeRiskSummary, riskSummary } from "./coverage-factories";

const ok = <T,>(data: T): ApiResult<T> => ({ ok: true, data });

const SIGNED_IN = {
  status: "signed-in" as const,
  session: {
    accessToken: "token",
    expiresAt: "2099-01-01T00:00:00Z",
    mode: "development" as const,
  },
  principal: {
    subject: "auditor",
    display_name: "Auditor",
    email: null,
    source: "development" as const,
    development: true,
    roles: ["auditor"],
    capabilities: ["risks:read", "alerts:read"],
    inactive_roles: [],
    unrecognized_roles: [],
    expires_at: null,
  },
};

const RULE = {
  rule_id: "everyone_has_access",
  title: "Everyone can reach this resource",
  detects: "An entry granting a world SID.",
  matters_because: "Everybody who can reach the share can reach this.",
  remediation: {
    summary: "Remove the Everyone entry and grant the group that needs it.",
    steps: ["Identify who actually needs access.", "Replace the entry."],
    caution: "A service account may be relying on it.",
  },
  enabled: true,
  subject_kind: "resource",
  version: "1",
  severities: { full_control: "critical" },
  requires_configuration: false,
};

function finding(overrides: Partial<FindingSummaryView> = {}): FindingSummaryView {
  return {
    key: "a".repeat(64),
    rule_id: "everyone_has_access",
    title: "Everyone can reach this resource",
    status: "open",
    severity: "critical",
    confidence: "confirmed",
    band: "full_control",
    qualifiers: [],
    subject: {
      resource_key: "\\\\fs01\\finance",
      share_key: null,
      principal_key: null,
      discriminator: null,
      kind: "resource",
    },
    detail: {},
    first_detected_at: "2026-09-01T00:00:00Z",
    detected_at: "2026-09-01T00:00:00Z",
    last_evaluated_at: "2026-09-14T00:00:00Z",
    resolved_at: null,
    occurrence_count: 1,
    evidence_count: 2,
    evidence_digest: "b".repeat(64),
    detail_url: "/api/v1/risks/findings/" + "a".repeat(64),
    ...overrides,
  };
}

function summary(overrides: Partial<RiskSummaryResponse> = {}): RiskSummaryResponse {
  return {
    coverage: {
      has_ever_run: true,
      evaluated_at: "2026-09-14T12:00:00Z",
      trigger: "full",
      complete: true,
      rules_run: ["everyone_has_access"],
      rules_skipped: [],
      truncation: null,
      evaluation_id: "11111111-1111-1111-1111-111111111111",
    },
    configuration: {
      version: "default",
      rules_enabled: 11,
      rules_disabled: [],
      marks_anything_sensitive: true,
    },
    severity_counts: { critical: 1, high: 0, medium: 0, low: 0, informational: 0 },
    rule_counts: { everyone_has_access: 1 },
    status_counts: { open: 1, resolved: 0 },
    total: 1,
    ...overrides,
  };
}

function page(items: FindingSummaryView[] = [finding()]): FindingsResponse {
  return {
    filters: { status: ["open"] },
    coverage: summary().coverage,
    configuration: summary().configuration,
    severity_counts: summary().severity_counts,
    rule_counts: summary().rule_counts,
    status_counts: summary().status_counts,
    items,
    page: { limit: 25, has_more: false, next_cursor: null, total: items.length, total_kind: "exact", truncation: null },
  };
}

const RULES: RiskRulesResponse = {
  rules: [RULE],
  configuration: summary().configuration,
};

async function renderPage(params: Record<string, string | string[]> = {}): Promise<void> {
  render(await RisksPage({ searchParams: Promise.resolve(params) }));
}

let api: ReturnType<typeof mockApi>;
let answer: () => unknown;

const HEALTHY = { health: "healthy", summary: "Collection is current.", concerns: [], collectors: [] };
const OLD = {
  ...HEALTHY,
  age: { old: 2, scopes: 5, maxDays: 7, oldest: { collector: "ntfs", target: "FS01", at: "2026-03-04T02:00:00Z" } },
};

beforeEach(() => {
  vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok(HEALTHY) as never);
  answer = () => page();
  api = mockApi(() => answer());
  vi.mocked(currentViewer).mockResolvedValue(SIGNED_IN);
  vi.mocked(adg.fetchRiskSummary).mockResolvedValue(ok(summary()));
  vi.mocked(adg.fetchRiskRules).mockResolvedValue(ok(RULES));
  vi.mocked(adg.fetchFinding).mockReset();
  // A live API: its response time is the data clock (no demo clock is read).
  vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: true, data: { runtime_mode: "production" }, date: "Tue, 15 Sep 2026 00:00:00 GMT" } as never);
});

describe("what the page says about its own coverage", () => {
  it("says the rules have never been evaluated, rather than showing an empty clean report", async () => {
    vi.mocked(adg.fetchRiskSummary).mockResolvedValue(
      ok(
        summary({
          coverage: {
            has_ever_run: false,
            evaluated_at: null,
            trigger: null,
            complete: false,
            rules_run: [],
            rules_skipped: [],
            truncation: null,
            evaluation_id: null,
          },
          severity_counts: { critical: 0, high: 0, medium: 0, low: 0, informational: 0 },
          rule_counts: {},
          status_counts: { open: 0, resolved: 0 },
          total: 0,
        }),
      ),
    );
    answer = () => page([]);

    await renderPage();

    expect(screen.getByText(/rules have never been evaluated/i)).toBeInTheDocument();
    expect(screen.getByText(/nothing has looked at it yet/i)).toBeInTheDocument();
  });

  it("says an incremental pass produced counts that are not totals", async () => {
    vi.mocked(adg.fetchRiskSummary).mockResolvedValue(
      ok(
        summary({
          coverage: { ...summary().coverage, complete: false, trigger: "incremental" },
        }),
      ),
    );

    await renderPage();

    expect(screen.getByText(/These counts are not totals/i)).toBeInTheDocument();
  });

  it("names the rules that did not run", async () => {
    vi.mocked(adg.fetchRiskSummary).mockResolvedValue(
      ok(
        summary({
          coverage: {
            ...summary().coverage,
            complete: false,
            rules_skipped: ["stale_direct_ace"],
          },
        }),
      ),
    );

    await renderPage();

    expect(screen.getByText(/stale_direct_ace/)).toBeInTheDocument();
  });

  it("says so even when the news is good", async () => {
    await renderPage();

    expect(screen.getByText(/A full pass covered the estate/i)).toBeInTheDocument();
  });
});

describe("what the page says about its own filters", () => {
  it("reports how many findings the status filter is hiding", async () => {
    answer = () => ({ ...page(), status_counts: { open: 1, resolved: 340 } });

    await renderPage();

    expect(await screen.findByText(/340 finding\(s\) are not shown/)).toBeInTheDocument();
  });

  it("says when a rule is turned off", async () => {
    vi.mocked(adg.fetchRiskSummary).mockResolvedValue(
      ok(
        summary({
          configuration: {
            ...summary().configuration,
            rules_disabled: ["stale_direct_ace"],
          },
        }),
      ),
    );

    await renderPage();

    expect(screen.getByText(/turned off in this installation/)).toBeInTheDocument();
  });

  it("says when nothing is marked sensitive", async () => {
    vi.mocked(adg.fetchRiskSummary).mockResolvedValue(
      ok(
        summary({
          configuration: { ...summary().configuration, marks_anything_sensitive: false },
        }),
      ),
    );

    await renderPage();

    expect(screen.getByText(/will not guess which data is sensitive/)).toBeInTheDocument();
  });

  it("does not call an empty filtered result a clean estate", async () => {
    answer = () => page([]);

    await renderPage();

    expect(await screen.findByText(/not the same as a clean estate/i)).toBeInTheDocument();
  });

  it("shows every severity in the counts, including the zeros", async () => {
    // A tile list that omitted the empty ones would make a report with no high findings
    // look like a report that has no high category.
    await renderPage();

    const strip = screen.getByLabelText("Severity counts");
    for (const severity of ["critical", "high", "medium", "low", "informational"]) {
      expect(within(strip).getByText(severity)).toBeInTheDocument();
    }
  });
});

describe("the findings list", () => {
  it("shows the finding, its severity, the place and how stale the claim is", async () => {
    await renderPage();

    const row = await screen.findByRole("row", { name: /Everyone can reach this resource/ });
    expect(within(row).getByText("critical")).toBeInTheDocument();
    expect(within(row).getAllByText("\\\\fs01\\finance").length).toBeGreaterThan(0);
    // The data clock names the basis of every relative age (never the browser's own time).
    expect(within(row).getAllByText(/before the API's response time/).length).toBeGreaterThan(0);
  });

  it("asks the server for the open findings, most severe first, and for no more than a page", async () => {
    await renderPage();
    await screen.findByRole("row", { name: /Everyone can reach this resource/ });

    const first = api.calls.find((call) => call.path === "/api/v1/risks/findings");
    expect(first?.params.getAll("status")).toEqual(["open"]);
    expect(first?.params.get("sort")).toBe("severity");
    expect(first?.params.get("limit")).toBe("25");
    expect(first?.params.get("cursor")).toBeNull();
  });

  it("links each row to the finding's own page", async () => {
    await renderPage();

    const link = await screen.findByRole("link", { name: /2 record\(s\)/ });
    expect(link.getAttribute("href")).toBe(`/risks/finding/${"a".repeat(64)}`);
  });

  it("sends the clicked header's key, ascending then descending, and never orders the page in hand", async () => {
    // Chosen so that an alphabetical sort of this page would differ from the server's order.
    const rows = [
      finding({ key: "1".repeat(64), title: "One", severity: "medium" }),
      finding({ key: "2".repeat(64), title: "Two", severity: "informational" }),
      finding({ key: "3".repeat(64), title: "Three", severity: "critical" }),
    ];
    answer = () => page(rows);
    const user = userEvent.setup();
    render(<FindingsList rules={[]} clock={CLOCK} />);
    await screen.findByRole("row", { name: /One/ });

    await user.click(screen.getByRole("button", { name: /^Confidence/ }));
    await vi.waitFor(() => expect(api.last().params.get("sort")).toBe("confidence"));
    await user.click(screen.getByRole("button", { name: /^Confidence/ }));
    await vi.waitFor(() => expect(api.last().params.get("sort")).toBe("-confidence"));
    expect(window.location.hash).toContain("sort=-confidence");
    // The rows are rendered in the order the server returned them.
    const names = screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("link")[0]?.textContent);
    expect(names).toEqual(["One", "Two", "Three"]);
  });

  it("offers the optional Rule and Status columns, hidden until chosen", async () => {
    answer = () => page();
    render(<FindingsList rules={[]} clock={CLOCK} />);
    await screen.findByRole("row", { name: /Everyone can reach this resource/ });

    expect(screen.queryByRole("columnheader", { name: /^Rule/ })).toBeNull();
    await userEvent.setup().click(screen.getByText("Columns"));
    expect(screen.getByRole("checkbox", { name: /Rule/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Status/ })).not.toBeChecked();
  });

  it("offers search (the API declares q for findings) and sends it from the address", async () => {
    // D-ADG-9: a substring search over the rule title and id, the resource, the share and the identity.
    window.history.replaceState(null, "", "/risks#q=finance");
    render(<FindingsList rules={[]} clock={CLOCK} />);
    await screen.findByRole("row", { name: /Everyone can reach this resource/ });

    expect(screen.getByRole("searchbox")).toHaveValue("finance");
    expect(api.calls.some((call) => call.params.get("q") === "finance")).toBe(true);
    expect(screen.getByText(/Search finds text anywhere in/)).toBeInTheDocument();
  });

  it("keeps the scope a link carries (a place or an identity) in the request", async () => {
    render(<FindingsList rules={[]} clock={CLOCK} place={"\\\\fs01\\finance"} principal="S-1-5-21-1" />);
    await screen.findByRole("row", { name: /Everyone can reach this resource/ });

    expect(api.calls[0]?.params.get("place")).toBe("\\\\fs01\\finance");
    expect(api.calls[0]?.params.get("principal")).toBe("S-1-5-21-1");
  });

  it("sends an old ?finding= link to the finding's own page", async () => {
    await expect(renderPage({ finding: "a".repeat(64) })).rejects.toThrow(`NEXT_REDIRECT /risks/finding/${"a".repeat(64)}`);
  });
});

describe("a finding's own page", () => {
  const detail: FindingDetailView = {
    finding: finding({
      subject: { resource_key: "\\\\fs01\\finance", share_key: null, principal_key: "S-1-1-0", discriminator: null, kind: "resource" },
    }),
    rule: RULE,
    evidence: [
      {
        kind: "ace",
        key: "ntfs_ace|finance|everyone",
        record: { trustee_sid: "S-1-1-0", access_mask: 2032127, ace_type: "allow" },
      },
    ],
    events: [
      {
        event_type: "opened",
        occurred_at: "2026-09-01T00:00:00Z",
        evaluation_id: "11111111-1111-1111-1111-111111111111",
        rule_version: "1",
        severity: "critical",
        confidence: "confirmed",
        evidence_digest: "b".repeat(64),
        previous_evidence_digest: null,
      },
    ],
    reproduces: true,
    reproduction_note: "This finding re-derives from the evidence stored with it.",
  };

  async function renderFinding(): Promise<void> {
    render(await FindingPage({ params: Promise.resolve({ key: "a".repeat(64) }) }));
  }

  it("shows the stored records themselves rather than a summary of them", async () => {
    // "Everyone -> Modify" is a sentence; it cannot be rebuilt into facts, and an auditor
    // asked to accept a finding on a sentence is being asked to take ADG's word for it.
    vi.mocked(adg.fetchFinding).mockResolvedValue(ok(detail));

    await renderFinding();

    const evidence = screen.getByLabelText("Evidence");
    expect(within(evidence).getByText("S-1-1-0")).toBeInTheDocument();
    expect(within(evidence).getByText("2032127")).toBeInTheDocument();
  });

  it("states the facts independently, at the data clock", async () => {
    vi.mocked(adg.fetchFinding).mockResolvedValue(ok(detail));

    await renderFinding();

    const facts = screen.getByRole("list", { name: "Facts" });
    expect(facts.textContent).toContain("Severity");
    expect(facts.textContent).toContain("First seen 2026-09-01 00:00 UTC");
    expect(facts.textContent).toContain("before the API's response time");
  });

  it("offers the next permitted step, prefilled, when the evidence names both ends", async () => {
    vi.mocked(adg.fetchFinding).mockResolvedValue(ok(detail));

    await renderFinding();

    const href = screen.getByRole("link", { name: "Investigate access" }).getAttribute("href") ?? "";
    expect(href).toContain("/access/investigate?");
    expect(href).toContain("principal=S-1-1-0");
    expect(decodeURIComponent(href)).toContain("resource=\\\\fs01\\finance");
  });

  it("says whether the finding still re-derives from its own evidence", async () => {
    vi.mocked(adg.fetchFinding).mockResolvedValue(ok(detail));

    await renderFinding();

    expect(screen.getByText(/re-derives from the evidence stored with it/)).toBeInTheDocument();
  });

  it("shows the remediation caution as prominently as the steps", async () => {
    // The most common way an access review does damage is removing a grant a service
    // account was quietly relying on. A page that said what to do and not what to check
    // first is an outage waiting for a maintenance window.
    vi.mocked(adg.fetchFinding).mockResolvedValue(ok(detail));

    await renderFinding();

    expect(screen.getByText(/Before you change anything/)).toBeInTheDocument();
    expect(screen.getByText(/service account may be relying on it/)).toBeInTheDocument();
  });

  it("keeps the finding key and the rule version under Technical details", () => {
    render(<FindingDetail detail={detail} clock={CLOCK} />);

    const technical = screen.getByText("Technical details").closest("details");
    expect(technical?.textContent).toContain("everyone_has_access@1");
    expect(technical?.textContent).toContain("a".repeat(64));
  });

  it("says so, with no second back link under the banner (the breadcrumb row has it), when the finding cannot be read", async () => {
    vi.mocked(adg.fetchFinding).mockResolvedValue({
      ok: false,
      failure: { kind: "not_found", status: 404, message: "That finding is not there.", detail: "No finding." },
    });

    await renderFinding();

    expect(screen.getByRole("alert")).toHaveTextContent("Not found: this finding");
    expect(screen.queryByRole("link", { name: /Back to/ })).toBeNull();
  });
});

describe("collection coverage beside the totals (ADG-DEMO-03)", () => {
  it("does not call the counts totals while a source is unavailable", async () => {
    vi.mocked(adg.fetchRiskSummary).mockResolvedValue(ok(riskSummary()));

    await renderPage();

    const heading = screen.getByRole("heading", { name: "These counts are not exhaustive" });
    // Announced: the reading sits in a status region, not only in the visual layout.
    expect(heading.closest("[role=status]")).not.toBeNull();
    expect(screen.queryByText(/A full pass covered the estate/i)).toBeNull();
    expect(screen.queryByText(/these counts are totals/i)).toBeNull();
  });

  it("shows the coverage line, the verdict in words, and the snapshot beside the counts", async () => {
    vi.mocked(adg.fetchRiskSummary).mockResolvedValue(ok(riskSummary()));

    await renderPage();
    const line = screen.getByRole("region", { name: "Collection behind these counts" });

    expect(line.textContent).toContain(
      "Coverage: 98 of 100 collection scopes collected completely · 1 unavailable · 1 partial · 1 holding older evidence",
    );
    expect(within(line).getByText("Incomplete")).toBeInTheDocument();
    expect(within(line).getByText("Not exhaustive:")).toBeInTheDocument();
    expect(line.textContent).toContain("Collected state 3f2a9c41d07e · 300 collector runs");
  });

  it("keeps the counts beside it: a failed source did not turn its findings into zero", async () => {
    vi.mocked(adg.fetchRiskSummary).mockResolvedValue(ok(riskSummary()));

    await renderPage();
    const held = screen.getByRole("list", { name: "Findings held from older evidence" });

    expect(held.textContent).toContain("ntfs (GP-FS-03)");
    expect(held.textContent).toContain("189 open finding(s)");
    expect(held.textContent).toContain("Older evidence, from the scan of 2026-09-17");
    // A partial scope's evidence is current; it is a coverage concern, not held evidence.
    expect(held.textContent).not.toContain("GP-MIG-FS01");
  });

  it("names the incomplete scopes one disclosure away", async () => {
    vi.mocked(adg.fetchRiskSummary).mockResolvedValue(ok(riskSummary()));

    await renderPage();
    const line = screen.getByRole("region", { name: "Collection behind these counts" });
    const disclosure = within(line).getByText("Which scopes are not complete (2)");

    expect(disclosure.tagName).toBe("SUMMARY");
    expect(line.textContent).toContain("ntfs (GP-FS-03): the latest scan could not reach its target");
    expect(within(line).getByRole("link", { name: /collector status page/ })).toHaveAttribute(
      "href",
      "/collectors",
    );
  });

  it("calls the counts totals only when evaluation and collection are both complete", async () => {
    vi.mocked(adg.fetchRiskSummary).mockResolvedValue(ok(completeRiskSummary()));

    await renderPage();

    expect(screen.getByRole("heading", { name: "These counts are totals" })).toBeInTheDocument();
    const line = screen.getByRole("region", { name: "Collection behind these counts" });
    expect(within(line).getByText("Exhaustive:")).toBeInTheDocument();
    expect(within(line).getByText("Complete")).toBeInTheDocument();
  });

  it("falls back to the evaluation-only banner for a server older than the coverage block", async () => {
    await renderPage();

    expect(screen.getByText(/A full pass covered the estate/i)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Collection behind these counts" })).toBeNull();
  });
});

describe("old collection", () => {
  it("says so above the findings when the web tier found scopes that last ran long ago", async () => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok(OLD) as never);

    await renderPage();

    expect(screen.getByRole("heading", { name: "Collection is old" })).toBeInTheDocument();
    expect(screen.getByText(/The oldest is ntfs on FS01, from 2026-03-04\./)).toBeInTheDocument();
  });

  it("adds nothing when no scope is old", async () => {
    await renderPage();

    expect(screen.queryByRole("heading", { name: "Collection is old" })).not.toBeInTheDocument();
  });

  it("makes no collection status read in a demo", async () => {
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: true, data: { runtime_mode: "demo" }, date: "Tue, 15 Sep 2026 00:00:00 GMT" } as never);
    vi.mocked(adg.fetchCollectionStatus).mockClear();

    await renderPage();

    expect(adg.fetchCollectionStatus).not.toHaveBeenCalled();
  });
});

describe("a collection status that could not be read", () => {
  it("is said above the findings, outside a demo", async () => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: false, failure: { kind: "unreachable", status: null, message: "x" } } as never);

    await renderPage();

    expect(screen.getByRole("heading", { name: "Collection status could not be read" })).toBeInTheDocument();
  });

  it("is not said when the account may not read it", async () => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: false, failure: { kind: "forbidden", status: 403, message: "no" } } as never);

    await renderPage();

    expect(screen.queryByRole("heading", { name: "Collection status could not be read" })).not.toBeInTheDocument();
  });
});
