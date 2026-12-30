// @vitest-environment jsdom
/**
 * The collector status page, from a stubbed API to the DOM.
 *
 * This is the page every empty table in ADG points at, so its acceptance criteria are not
 * about layout. They are:
 *
 * * a failure on one server is **visible** even when another succeeded — the defect Phase 6D
 *   found in the backend, asserted again here so that a future page which shows only the
 *   latest run per collector fails a test rather than quietly hiding it;
 * * the **last successful** and the **last failed** scan are both on screen, because a scope
 *   whose latest run failed still has data on screen and the page has to say how old it is;
 * * an object count of **zero** is annotated, because a collector that ran cleanly and
 *   stored nothing reports success everywhere else in the product;
 * * the error summary is **grouped**, and the widespread codes come first.
 *
 * The page is a React server component — an async function returning an element tree — so it
 * is awaited and rendered directly, with the API module stubbed at its boundary.
 */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiResult } from "@/lib/api/client";
import type {
  CollectionOperations,
  ObjectCounts,
  RunOutcome,
  ScopeOperations,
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

vi.mock("@/lib/api/adg", () => ({
  fetchCollectionOperations: vi.fn(),
  fetchCollectionStatus: vi.fn(),
  fetchScanRuns: vi.fn(),
  fetchRuntime: vi.fn(),
  fetchDemoInfo: vi.fn(),
}));

import * as adg from "@/lib/api/adg";
import { mockApi, pageOf } from "./list-support";
import { currentViewer } from "@/lib/auth/current";
import CollectorsPage from "@/app/collectors/page";

const ok = <T,>(data: T): ApiResult<T> => ({ ok: true, data });

const SIGNED_IN = {
  status: "signed-in" as const,
  session: { accessToken: "token", expiresAt: "2099-01-01T00:00:00Z" },
  principal: {
    subject: "ops",
    display_name: "Ops",
    email: null,
    source: "development" as const,
    development: true,
    roles: ["auditor"],
    capabilities: ["collectors:read"],
    inactive_roles: [],
    unrecognized_roles: [],
    expires_at: null,
  },
};

function run(overrides: Partial<RunOutcome> = {}): RunOutcome {
  return {
    run_id: "11111111-1111-1111-1111-111111111111",
    collector: "ntfs",
    collector_host: "FS01",
    target: "FS01",
    status: "succeeded",
    started_at: "2026-09-14T08:00:00Z",
    completed_at: "2026-09-14T08:04:00Z",
    error_count: 0,
    batches_reported: 2,
    batches_received: 2,
    observations_reported: 100,
    observations_applied: 100,
    declared_scopes: 1,
    reconciled_scopes: 1,
    incremental: false,
    downgrade_reason: null,
    completeness: "complete",
    shortfall: null,
    ...overrides,
  };
}

function scope(overrides: Partial<ScopeOperations> = {}): ScopeOperations {
  const latest = overrides.latest ?? run();
  return {
    collector: latest.collector,
    target: latest.target,
    label: latest.target === null ? latest.collector : `${latest.collector} (${latest.target})`,
    completeness: latest.completeness,
    has_ever_succeeded: true,
    stale_success: false,
    note: null,
    latest,
    last_success: latest,
    last_failure: null,
    ...overrides,
  };
}

const COUNTS: ObjectCounts = {
  principals: 41,
  membership_edges: 49,
  servers: 3,
  shares: 7,
  share_aces: 9,
  directories: 21,
  ntfs_aces: 108,
  scan_runs: 8,
  total: 238,
};

function report(overrides: Partial<CollectionOperations> = {}): CollectionOperations {
  const errors = overrides.errors ?? [];
  return {
    health: "healthy",
    summary: "Collection is current for: ntfs.",
    notes: [],
    scopes: [scope()],
    counts: COUNTS,
    errors,
    errors_page: { limit: 20, has_more: false, next_cursor: null, total: errors.length, total_kind: "exact", truncation: null },
    total_errors: 0,
    ...overrides,
  };
}

const HEALTHY = { health: "healthy", summary: "Collection is current.", concerns: [], collectors: [] };
const OLD = {
  ...HEALTHY,
  age: { old: 2, scopes: 5, maxDays: 7, oldest: { collector: "ntfs", target: "FS01", at: "2026-03-04T02:00:00Z" } },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok(HEALTHY) as never);
  vi.mocked(currentViewer).mockResolvedValue(SIGNED_IN as never);
  // The run history reads its own pages through the proxy (tests/scan-runs-list.test.tsx covers the list itself).
  mockApi(() => pageOf([]));
  // A live API: its response time is the data clock (no demo clock is read).
  vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: true, data: { runtime_mode: "production" }, date: "Tue, 15 Sep 2026 00:00:00 GMT" } as never);
});

async function renderPage(data: CollectionOperations) {
  vi.mocked(adg.fetchCollectionOperations).mockResolvedValue(ok(data));
  render(await CollectorsPage());
}

/** The row of the scopes table whose first cell contains `label`. */
function scopeRow(label: string): HTMLElement {
  const table = screen.getByRole("table", { name: /One row per collector and target/ });
  const cell = within(table).getByText(label);
  const row = cell.closest("tr");
  if (row === null) {
    throw new Error(`no row for ${label}`);
  }
  return row;
}

describe("a failure is never hidden by a success elsewhere", () => {
  const MIXED = report({
    health: "failed",
    summary: "A collector's most recent run failed.",
    notes: ["ntfs (FS03) has never completed a run."],
    scopes: [
      scope({ latest: run({ target: "FS01" }) }),
      scope({
        latest: run({
          target: "FS02",
          status: "partial",
          completeness: "partial",
          error_count: 2,
          shortfall: "2 object(s) could not be read.",
        }),
      }),
      scope({
        latest: run({ target: "FS03", status: "failed", completeness: "none", error_count: 1 }),
        has_ever_succeeded: false,
        last_success: null,
        last_failure: run({ target: "FS03", status: "failed", completeness: "none" }),
        note: "ntfs (FS03) has never completed a run.",
      }),
    ],
  });

  it("shows one row per server, not one per collector kind", async () => {
    await renderPage(MIXED);

    expect(scopeRow("ntfs (FS01)")).toBeTruthy();
    expect(scopeRow("ntfs (FS02)")).toBeTruthy();
    expect(scopeRow("ntfs (FS03)")).toBeTruthy();
  });

  it("says how much of the estate is complete, as a fraction", async () => {
    await renderPage(MIXED);

    expect(screen.getByText(/1 of 3 scopes are complete/)).toBeTruthy();
  });

  it("raises an alert rather than a status when something is unobserved", async () => {
    await renderPage(MIXED);

    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
  });

  it("lists what needs attention above the detail", async () => {
    await renderPage(MIXED);

    expect(screen.getByText("What needs attention")).toBeTruthy();
    // Twice on purpose: once in the summary list at the top, and once on the scope's own
    // row. The page uses the API's sentence verbatim in both places rather than wording it
    // twice, which is how the two would come to disagree.
    expect(screen.getAllByText("ntfs (FS03) has never completed a run.")).toHaveLength(2);
  });

  it("names what an incomplete run failed to deliver", async () => {
    await renderPage(MIXED);

    expect(within(scopeRow("ntfs (FS02)")).getByText(/2 object\(s\) could not be read/)).toBeTruthy();
  });
});

describe("both of the runs an operator needs", () => {
  it("shows the last success and the last failure of the same scope", async () => {
    const success = run({ run_id: "aaa", completed_at: "2026-09-13T08:00:00Z" });
    const failure = run({
      run_id: "bbb",
      status: "failed",
      completeness: "none",
      completed_at: "2026-09-14T08:00:00Z",
    });
    await renderPage(
      report({
        health: "failed",
        scopes: [
          scope({
            latest: failure,
            last_success: success,
            last_failure: failure,
            stale_success: true,
            note: "The latest ntfs (FS01) run failed.",
          }),
        ],
      }),
    );

    const row = scopeRow("ntfs (FS01)");

    expect(within(row).getByText(/2026-09-13 08:00:00 UTC/)).toBeTruthy();
    expect(within(row).getByText(/2026-09-14 08:00:00 UTC/)).toBeTruthy();
  });

  it("warns that a stale success is not the latest attempt", async () => {
    const failure = run({ run_id: "bbb", status: "failed", completeness: "none" });
    await renderPage(
      report({
        health: "failed",
        scopes: [
          scope({
            latest: failure,
            last_success: run({ run_id: "aaa" }),
            last_failure: failure,
            stale_success: true,
          }),
        ],
      }),
    );

    expect(screen.getByText(/the data on screen is from this run/i)).toBeTruthy();
  });

  it("distinguishes 'never succeeded' from 'never failed'", async () => {
    // Two absences with opposite meanings, and the worst state on the page is the first.
    await renderPage(
      report({
        health: "failed",
        scopes: [
          scope({
            latest: run({ status: "failed", completeness: "none" }),
            has_ever_succeeded: false,
            last_success: null,
            last_failure: run({ status: "failed", completeness: "none" }),
          }),
        ],
      }),
    );

    const row = scopeRow("ntfs (FS01)");

    expect(within(row).getByText("never")).toBeTruthy();
    expect(within(row).queryByText("none")).toBeNull();
  });

  it("shows 'none' where a scope has never failed", async () => {
    await renderPage(report());

    expect(within(scopeRow("ntfs (FS01)")).getByText("none")).toBeTruthy();
  });
});

describe("what is stored", () => {
  it("shows a count for every kind of object", async () => {
    await renderPage(report());

    const table = screen.getByRole("table", { name: /What the collectors actually wrote/ });

    expect(within(table).getByText("108")).toBeTruthy();
    expect(within(table).getByText("Identities")).toBeTruthy();
  });

  it("annotates a zero rather than printing it bare", async () => {
    // The number this panel exists for. A collector that ran cleanly and wrote nothing
    // reports success everywhere else in ADG; this is the only place it shows.
    await renderPage(report({ counts: { ...COUNTS, ntfs_aces: 0 } }));

    const table = screen.getByRole("table", { name: /What the collectors actually wrote/ });

    // A-7: missing evidence is said to be missing evidence, never that nobody has access.
    expect(within(table).getByText(/missing evidence, not a finding that nobody has access/)).toBeTruthy();
  });

  it("renders the panel even when the store is completely empty", async () => {
    await renderPage(
      report({
        health: "no_data",
        scopes: [],
        counts: {
          principals: 0,
          membership_edges: 0,
          servers: 0,
          shares: 0,
          share_aces: 0,
          directories: 0,
          ntfs_aces: 0,
          scan_runs: 0,
          total: 0,
        },
      }),
    );

    expect(screen.getByText("What is stored")).toBeTruthy();
    // Said where the scopes table would be, and again where the run list would be. Both
    // are places a reader might otherwise conclude "there is nothing there".
    expect(
      screen.getAllByText(/empty because nothing ran|no collector has reported/i).length,
    ).toBeGreaterThan(0);
  });
});

describe("the error summary", () => {
  const group = (code: string, count: number, overrides: Partial<CollectionOperations["errors"][number]> = {}) => ({
    code,
    count,
    collectors: ["ntfs"],
    latest_occurred_at: "2026-09-14T08:00:00Z",
    sample_targets: [],
    is_widespread: false,
    ...overrides,
  });
  const errorsAnswer = (errors: CollectionOperations["errors"], total = errors.length) => (call: { path: string }) =>
    call.path === "/api/v1/collection/operations"
      ? { ...report({ errors }), errors_page: { limit: 20, has_more: false, next_cursor: null, total, total_kind: "exact", truncation: null } }
      : pageOf([]);

  it("groups by code, in the order the server sends them, and marks the widespread one", async () => {
    // The browser orders nothing: a widespread code that the server sent second stays second.
    const errors = [
      group("path_too_long", 90, { sample_targets: ["\\\\FS01\\a"] }),
      group("access_denied", 2, { collectors: ["ntfs", "smb"], is_widespread: true, sample_targets: ["\\\\FS02\\b"] }),
    ];
    const api = mockApi(errorsAnswer(errors));
    await renderPage(report({ total_errors: 92, errors }));

    const table = await screen.findByRole("table", { name: /Collector failures, grouped by code/ });
    const rows = within(table).getAllByRole("row").slice(1);

    expect(within(rows[0]).getByText("path_too_long")).toBeTruthy();
    expect(within(rows[1]).getByText("access_denied")).toBeTruthy();
    expect(within(rows[1]).getByText("widespread")).toBeTruthy();
    const call = api.calls.find((c) => c.path === "/api/v1/collection/operations");
    expect(call?.params.get("sort")).toBe("-count");
  });

  it("says a collector's access_denied is incomplete evidence, not a finding about anyone's access (A-7)", async () => {
    const errors = [group("access_denied", 2, { collectors: ["ntfs"], sample_targets: ["\\\\FS02\\b"] })];
    mockApi(errorsAnswer(errors));
    await renderPage(report({ total_errors: 2, errors }));
    expect(await screen.findByText(/is a collector that could not read something/)).toBeInTheDocument();
    expect(screen.getByText(/it is not a finding about anyone.s access, and what it could not read is unknown, not empty/)).toBeInTheDocument();
  });

  it("sorts on the server, by the clicked column, and counts every code exactly", async () => {
    const errors = [group("ten_of_them", 10), group("nine_of_them", 9)];
    const api = mockApi(errorsAnswer(errors, 57));
    await renderPage(report({ total_errors: 19, errors, errors_page: { limit: 20, has_more: true, next_cursor: "c2", total: 57, total_kind: "exact", truncation: null } }));
    const table = await screen.findByRole("table", { name: /Collector failures, grouped by code/ });
    const codes = () =>
      within(table)
        .getAllByRole("rowheader")
        .map((cell) => cell.textContent);

    expect(codes()).toEqual(["ten_of_them", "nine_of_them"]);
    expect(await screen.findByText("57 error codes")).toBeTruthy();
    await userEvent.setup().click(within(table).getByRole("button", { name: /^Code/ }));
    await vi.waitFor(() => expect(api.calls.filter((c) => c.path === "/api/v1/collection/operations").at(-1)?.params.get("sort")).toBe("code"));
    // The rows stay as the server sent them: the browser does not re-order a page.
    expect(codes()).toEqual(["ten_of_them", "nine_of_them"]);
  });

  it("does not present an absence of errors as complete coverage", async () => {
    // A scope that has never run reports nothing at all, so "no errors" and "nothing
    // missed" are different statements.
    await renderPage(report());

    expect(screen.getByText(/not the same as complete coverage/)).toBeTruthy();
  });
});

describe("when the page cannot be loaded at all", () => {
  it("renders the failure rather than an empty shell", async () => {
    vi.mocked(adg.fetchCollectionOperations).mockResolvedValue({
      ok: false,
      failure: {
        kind: "unreachable",
        status: null,
        message: "The ADG API at http://localhost:8000 did not respond.",
      },
    });

    render(await CollectorsPage());

    expect(screen.getByText(/could not reach its API/i)).toBeTruthy();
  });

  it("does not claim the collectors are fine when the account may not see them", async () => {
    vi.mocked(adg.fetchCollectionOperations).mockResolvedValue({
      ok: false,
      failure: {
        kind: "forbidden",
        status: 403,
        message: "This request requires the 'collectors:read' capability.",
      },
    });

    render(await CollectorsPage());

    expect(screen.getByText(/collectors:read/)).toBeTruthy();
    expect(screen.queryByText(/scopes are current and complete/)).toBeNull();
  });
});

describe("old collection", () => {
  const SENTENCE = /2 of 5 collection scopes were last run more than 7 days ago\. The oldest is ntfs on FS01, from 2026-03-04\./;

  it("is the main banner when the API says healthy, and nothing on the page calls it current", async () => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok(OLD) as never);

    await renderPage(report());

    const banner = screen.getByRole("heading", { name: /Collection:\s*status\s*old/ }).closest(".banner") as HTMLElement;
    expect(banner).toHaveClass("banner-warning");
    expect(banner).toHaveTextContent(SENTENCE);
    expect(banner).not.toHaveTextContent(/complete|healthy/);
    expect(document.body.textContent).not.toMatch(/is current|are current/);
    expect(screen.queryByRole("link", { name: /Open Collectors/ })).not.toBeInTheDocument();
  });

  it("keeps the 'N of M scopes are complete' detail when not every scope is complete, and still never says current", async () => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok(OLD) as never);
    const partial = scope({ latest: run({ target: "FS02", completeness: "partial" }) });

    await renderPage(report({ scopes: [scope(), partial] }));

    const banner = screen.getByRole("heading", { name: /Collection:\s*status\s*old/ }).closest(".banner") as HTMLElement;
    expect(banner).toHaveTextContent(SENTENCE);
    expect(banner).toHaveTextContent("1 of 2 scopes are complete, 1 incomplete.");
    expect(document.body.textContent).not.toMatch(/is current|are current/);
  });

  it("is added as plain text in the main banner of a failed or incomplete collection that is also old", async () => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok(OLD) as never);

    await renderPage(report({ health: "incomplete", summary: "Two scopes are incomplete." }));

    const banner = screen.getByRole("heading", { name: /Collection:\s*status\s*incomplete/ }).closest(".banner") as HTMLElement;
    expect(banner).toHaveTextContent("Two scopes are incomplete.");
    expect(banner).toHaveTextContent(SENTENCE);
  });

  it("changes nothing when no scope is old", async () => {
    await renderPage(report());
    expect(screen.getByRole("heading", { name: /Collection:\s*status\s*healthy/ })).toBeInTheDocument();
    expect(screen.getByText(/All 1 collection scopes are current and complete\./)).toBeInTheDocument();
  });

  it("reads no collection status in a demo", async () => {
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: true, data: { runtime_mode: "demo" }, date: "Tue, 15 Sep 2026 00:00:00 GMT" } as never);
    vi.mocked(adg.fetchCollectionStatus).mockClear();

    await renderPage(report());

    expect(adg.fetchCollectionStatus).not.toHaveBeenCalled();
  });
});

describe("a collection status that could not be read", () => {
  it("is said above the report, outside a demo", async () => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: false, failure: { kind: "unreachable", status: null, message: "x" } } as never);

    await renderPage(report());

    expect(screen.getByRole("heading", { name: "Collection status could not be read" })).toBeInTheDocument();
  });

  it("is not said when the account may not read it", async () => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: false, failure: { kind: "forbidden", status: 403, message: "no" } } as never);

    await renderPage(report());

    expect(screen.queryByRole("heading", { name: "Collection status could not be read" })).not.toBeInTheDocument();
  });
});
