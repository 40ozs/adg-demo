// @vitest-environment jsdom
/**
 * The Changes list (D-ADG-1, D-ADG-9): a compact table, one row per change, that opens in place; the server pages,
 * searches and sorts it. The window ends at the data clock. A sort that needs the whole window is refused by the
 * server over its scan budget, and the list says so, keeps its order and page, and names a shorter window.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ChangesList } from "@/components/lists/ChangesList";
import type { ChangeView } from "@/lib/contracts";
import type { ReportingClock } from "@/lib/clock";
import { envelope, mockApi, type Recorded } from "./list-support";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const CLOCK: ReportingClock = { now: new Date("2026-09-15T00:00:00Z"), reference: "15 September 2026", basis: "dataset" };
const PATH = "/api/v1/changes";

function change(i: number, over: Partial<ChangeView> = {}): ChangeView {
  return {
    kind: "ntfs_ace",
    key: `\\\\fs01\\share${String(i)}|S-1-1-0|allow`,
    action: "modified",
    significance: "security",
    direction: "broadened",
    severity: "high",
    reasons: ["Everyone was granted access."],
    rule_ids: ["ace.allow.broad"],
    at: "2026-09-14T09:00:00Z",
    window: { after: "2026-09-13T09:00:00Z", at_or_before: "2026-09-14T09:00:00Z", is_exact: false, duration_seconds: 86_400 },
    reconstructed: false,
    subject: { container_kind: "ntfs_resource", container_key: `\\\\fs01\\share${String(i)}`, related_kind: "principal", related_key: "S-1-1-0" },
    before: null,
    after: {
      present: true,
      valid_from: "2026-09-14T09:00:00Z",
      last_seen_at: "2026-09-14T09:00:00Z",
      valid_to: null,
      origin: "observed",
      opened_by_run_id: "r1",
      last_seen_run_id: "r1",
      state: { trustee_key: "S-1-1-0" },
    },
    deltas: [],
    edit: null,
    ...over,
  };
}

const SUMMARY = {
  window_from: "2026-09-08T00:00:00.000Z",
  window_to: "2026-09-15T00:00:00.000Z",
  total: 120,
  returned: 120,
  excluded: 40,
  highest_severity: "high",
  reconstructed: 0,
  truncated: false,
  by_action: { modified: 80 },
  by_significance: { security: 80 },
  by_severity: { high: 80 },
  by_kind: { ntfs_ace: 80 },
};

function feed(rows: ChangeView[], over: Record<string, unknown> = {}, page: Record<string, unknown> = {}) {
  return {
    filters: { window_from: SUMMARY.window_from, window_to: SUMMARY.window_to, scope_target: null, scope_key: null, kinds: null, actions: ["added", "modified", "removed"], significance: ["security", "undetermined"], min_severity: "info" },
    changes: rows,
    edits: [],
    page: { limit: 25, has_more: false, next_cursor: null, total: rows.length, total_kind: "lower_bound", bound: rows.length, truncation: null, ...page },
    scanned: rows.length,
    scan_exhausted: false,
    ...over,
  };
}

const calls = (api: { calls: Recorded[] }) => api.calls.filter((c) => c.path === PATH);
const header = (name: RegExp) => within(screen.getByRole("columnheader", { name })).getByRole("button");
const objects = () => screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("rowheader")[0]?.textContent ?? "");

beforeEach(() => {
  window.history.replaceState(null, "", "/changes");
});

describe("the Changes list", () => {
  it("asks for the window that ends at the data clock, newest recorded first", async () => {
    const api = mockApi((call) => (call.path === PATH ? feed([change(1), change(2)]) : SUMMARY));
    render(<ChangesList clock={CLOCK} />);
    await screen.findAllByRole("row");

    const first = calls(api)[0] as Recorded;
    expect(first.params.get("to")).toBe("2026-09-15T00:00:00.000Z");
    expect(first.params.get("from")).toBe("2026-09-08T00:00:00.000Z");
    expect(first.params.get("sort")).toBe("-at");
    // The default shows permission changes: no significance or action is sent, so the server's default applies.
    expect(first.params.has("significance")).toBe(false);
    // The counts over the whole window come from the summary, and say what the table hides.
    expect(await screen.findByText(/hidden/i)).toBeInTheDocument();
  });

  it("opens a row in place to show its detail, and closes it again", async () => {
    mockApi((call) => (call.path === PATH ? feed([change(1)]) : SUMMARY));
    const user = userEvent.setup();
    render(<ChangesList clock={CLOCK} />);
    const toggle = await screen.findByRole("button", { name: /Show details/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Why access changed" })).not.toBeInTheDocument();

    await user.click(toggle);
    expect(screen.getByRole("button", { name: /Hide details/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "Why access changed" })).toHaveAttribute("href", expect.stringContaining("/changes/impact"));
    expect(screen.getByRole("link", { name: "Full history of this object" })).toBeInTheDocument();
    expect(screen.getByText(/when a collector looked/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Hide details/ }));
    expect(screen.queryByRole("link", { name: "Why access changed" })).not.toBeInTheDocument();
  });

  it("never calls a first sighting an addition", async () => {
    mockApi((call) => (call.path === PATH ? feed([change(1, { action: "first_observed" })]) : SUMMARY));
    render(<ChangesList clock={CLOCK} />);
    await screen.findAllByRole("row");
    expect(screen.getAllByText(/First seen/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/^Added$/)).not.toBeInTheDocument();
  });

  it.each([
    ["Object", "object"],
    ["What happened", "action"],
    ["Effect on access", "direction"],
    ["Severity", "severity"],
  ])("sends %s as the server key %s and shows the rows in the server's order", async (label, key) => {
    // The server answers in an order no browser comparison of the column would produce.
    const rows = [change(9), change(1), change(5)];
    const api = mockApi((call) => (call.path === PATH ? feed(rows) : SUMMARY));
    const user = userEvent.setup();
    render(<ChangesList clock={CLOCK} />);
    await screen.findAllByRole("row");
    await user.click(header(new RegExp(`^${label}`)));
    await waitFor(() => expect(calls(api).at(-1)?.params.get("sort")).toBe(key));
    expect(objects()[0]).toContain("share9");
    expect(objects()[1]).toContain("share1");
    expect(objects()[2]).toContain("share5");
  });

  it("combines q with the window, the sort and the page, and finds it again from the address", async () => {
    window.history.replaceState(null, "", "/changes#q=finance&days=30&sort=severity&page=2");
    const api = mockApi((call) => (call.path === PATH ? feed([change(1)], {}, { next_cursor: call.params.get("cursor") === null ? "25" : null, has_more: call.params.get("cursor") === null, total: 40 }) : SUMMARY));
    render(<ChangesList clock={CLOCK} />);
    await waitFor(() => expect(calls(api).some((c) => c.params.get("cursor") === "25")).toBe(true));
    const paged = calls(api).find((c) => c.params.get("cursor") === "25") as Recorded;
    expect(paged.params.get("q")).toBe("finance");
    expect(paged.params.get("sort")).toBe("severity");
    expect(paged.params.get("from")).toBe("2026-08-16T00:00:00.000Z");
    expect(screen.getByRole("searchbox")).toHaveValue("finance");
    expect(screen.getByText(/Search finds text anywhere in/)).toBeInTheDocument();
  });

  it("sends the everything view as repeated significance and action parameters", async () => {
    window.history.replaceState(null, "", "/changes#show=all");
    const api = mockApi((call) => (call.path === PATH ? feed([change(1)]) : SUMMARY));
    render(<ChangesList clock={CLOCK} />);
    await screen.findAllByRole("row");
    const asked = calls(api).at(-1) as Recorded;
    expect(asked.params.getAll("significance")).toEqual(["security", "metadata", "noise", "undetermined"]);
    expect(asked.params.getAll("action")).toEqual(["added", "modified", "removed", "first_observed"]);
  });

  it("names one scope on every request", async () => {
    const api = mockApi((call) => (call.path === PATH ? feed([change(1)]) : SUMMARY));
    render(<ChangesList clock={CLOCK} scope={{ name: "server", key: "fs01" }} />);
    await screen.findAllByRole("row");
    expect(calls(api).every((c) => c.params.get("server") === "fs01")).toBe(true);
  });
});

describe("a window the server will not order", () => {
  it("keeps the order and the page, and says why and that a shorter window orders it", async () => {
    const refusal = envelope("sort_not_available", 422, [{ field: "sort", issue: "window_too_large", scan_budget: 4000 }]);
    mockApi((call) => (call.path !== PATH ? SUMMARY : call.params.get("sort") === "object" ? refusal : feed([change(7), change(3)])));
    const user = userEvent.setup();
    render(<ChangesList clock={CLOCK} />);
    await screen.findAllByRole("row");

    await user.click(header(/^Object/));

    expect(await screen.findByText(/cannot order this list by that column/)).toBeInTheDocument();
    expect(screen.getByText(/larger than one request may classify \(limit 4,000\)/)).toBeInTheDocument();
    expect(screen.getByText(/choose a shorter window/)).toBeInTheDocument();
    expect(screen.getByText(/previous order and page are kept/i)).toBeInTheDocument();
    expect(objects()[0]).toContain("share7");
    expect(window.location.hash).not.toContain("object");
  });

  it("says the count is a floor, not a total, when the server stopped counting", async () => {
    mockApi((call) => (call.path === PATH ? feed([change(1)], {}, { total: 4000, bound: 4000, truncation: "The count stopped at the scan budget." }) : SUMMARY));
    render(<ChangesList clock={CLOCK} />);
    expect(await screen.findByText(/At least 4,000 changes/)).toBeInTheDocument();
    expect(screen.getByText(/stopped at the scan budget/)).toBeInTheDocument();
  });
});
