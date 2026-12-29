// @vitest-environment jsdom
/**
 * Per-list search (`q`, D-ADG-9): findings, alerts, servers and shares. The server matches a case-insensitive substring
 * in the fields named in SEARCH-FIELDS.md, over every row the caller may read, together with every filter, the sort and
 * the page. The list sends it, shows it as a removable chip with the result count, keeps it in the address fragment, and
 * finds it again on return. A search shorter than the API accepts is not sent.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { AlertsList } from "@/components/lists/AlertsList";
import { FindingsList } from "@/components/lists/FindingsList";
import { ServerSharesList, ServersList } from "@/components/lists/ResourceLists";
import type { ReportingClock } from "@/lib/clock";
import { shareSummary } from "./factories";
import { mockApi, pageOf, type Recorded } from "./list-support";

const CLOCK: ReportingClock = { now: new Date("2026-09-15T00:00:00Z"), reference: null, basis: "dataset" };

const finding = (i: number) => ({
  key: i.toString(16).padStart(64, "0"),
  rule_id: "everyone_has_access",
  title: `Finding ${String(i).padStart(2, "0")}`,
  status: "open",
  severity: "critical",
  confidence: "confirmed",
  band: "full_control",
  qualifiers: [],
  subject: { resource_key: `\\\\fs01\\share${String(i)}`, share_key: null, principal_key: null, discriminator: null, kind: "resource" },
  detail: {},
  first_detected_at: "2026-09-01T00:00:00Z",
  detected_at: "2026-09-01T00:00:00Z",
  last_evaluated_at: "2026-09-14T00:00:00Z",
  resolved_at: null,
  occurrence_count: 1,
  evidence_count: 2,
  evidence_digest: "b".repeat(64),
  detail_url: "",
});
const alert = (i: number) => ({
  alert_key: i.toString(16).padStart(64, "0"),
  trigger: "watched_resource_acl_changed",
  trigger_description: "",
  lifecycle: "transient",
  status: "open",
  summary: `Alert ${String(i)}`,
  watch_id: null,
  watch_label: "Finance",
  resource_key: null,
  share_key: null,
  principal_key: null,
  first_raised_at: "2026-09-14T09:00:00Z",
  last_raised_at: "2026-09-14T09:05:00Z",
  last_notified_at: null,
  resolved_at: null,
  occurrence_count: i,
  suppressed_total: 0,
  suppressed_since_notice: 0,
  payload: {},
  detail_url: "",
});
const server = (i: number) => ({
  key: `fs${String(i)}`,
  name: `fs${String(i)}`,
  dns_host_name: null,
  netbios_name: null,
  computer_sid: null,
  domain_sid: null,
  is_domain_member: null,
  operating_system: null,
  share_count: i,
});

interface Case {
  readonly name: string;
  readonly path: string;
  readonly element: () => React.ReactElement;
  readonly rows: (n: number) => unknown[];
  readonly extra?: Record<string, unknown>;
  /** A filter the list offers (a select by name) and one of its values. */
  readonly filter?: { name: string; value: string; param: string; sent: string };
  /** A header to click and the sort key it sends first. */
  readonly header: { name: RegExp; sort: string };
  /** What the help line names. */
  readonly help: RegExp;
}

const CASES: Case[] = [
  {
    name: "findings",
    path: "/api/v1/risks/findings",
    element: () => <FindingsList rules={[]} clock={CLOCK} />,
    rows: (n) => Array.from({ length: n }, (_, i) => finding(i)),
    extra: { filters: { status: ["open"] }, status_counts: { open: 60, resolved: 0 }, coverage: null, configuration: null },
    filter: { name: "severity", value: "critical", param: "severity", sent: "critical" },
    header: { name: /^Confidence/, sort: "confidence" },
    help: /rule's title and id/,
  },
  {
    name: "alerts",
    path: "/api/v1/alerts",
    element: () => <AlertsList clock={CLOCK} />,
    rows: (n) => Array.from({ length: n }, (_, i) => alert(i)),
    extra: { filters: {}, status_counts: { open: 60 }, trigger_counts: {} },
    filter: { name: "trigger", value: "watched_resource_acl_changed", param: "trigger", sent: "watched_resource_acl_changed" },
    header: { name: /^Occurrences/, sort: "-occurrence_count" },
    help: /alert's text, its watch/,
  },
  {
    name: "servers",
    path: "/api/v1/servers",
    element: () => <ServersList />,
    rows: (n) => Array.from({ length: n }, (_, i) => server(i)),
    header: { name: /^Shares/, sort: "-share_count" },
    help: /server's key, name, DNS name/,
  },
  {
    name: "shares",
    path: "/api/v1/servers/fs01/shares",
    element: () => <ServerSharesList serverKey="fs01" />,
    rows: (n) => Array.from({ length: n }, (_, i) => shareSummary({ key: `fs01|s${String(i)}`, name: `S${String(i)}`, unc_path: `\\\\FS01\\S${String(i)}` })),
    header: { name: /^Type/, sort: "share_type" },
    help: /share's name, its UNC path/,
  },
];

/** A server that matches `q` as a substring of the row's JSON, as the API does, and pages by offset cursors. */
function serverOf(c: Case) {
  const all = c.rows(60);
  return mockApi((call: Recorded) => {
    const q = (call.params.get("q") ?? "").toLowerCase();
    const matched = q === "" ? all : all.filter((row) => JSON.stringify(row).toLowerCase().includes(q));
    const at = Number(call.params.get("cursor") ?? 0);
    const limit = Number(call.params.get("limit") ?? 25);
    return { ...pageOf(matched.slice(at, at + limit), { total: matched.length, next_cursor: at + limit < matched.length ? String(at + limit) : null }), ...c.extra };
  });
}
const apiCalls = (api: ReturnType<typeof mockApi>, c: Case) => api.calls.filter((call) => call.path === c.path);
const box = () => screen.getByRole("searchbox");

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

describe.each(CASES)("search on $name", (c) => {
  it("sends q, shows the chip and the count, keeps q in the fragment, and says what it matches", async () => {
    const api = serverOf(c);
    const user = userEvent.setup();
    render(c.element());
    await screen.findAllByRole("row");

    // The help line names the fields (SEARCH-FIELDS.md) and the matching rule.
    expect(screen.getByText(c.help)).toBeInTheDocument();
    expect(screen.getByText(/anywhere in/)).toBeInTheDocument();

    await user.type(box(), "7");
    await user.keyboard("{Enter}");
    // "7" is one character: the API takes two, so nothing was sent and the list says why.
    expect(await screen.findByText(/Search needs at least 2 characters/)).toBeInTheDocument();
    expect(apiCalls(api, c).every((call) => call.params.get("q") !== "7")).toBe(true);

    await user.clear(box());
    await user.type(box(), "12");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(window.location.hash).toContain("q=12"));
    expect(apiCalls(api, c).at(-1)?.params.get("q")).toBe("12");
    const chip = await screen.findByText("12", { selector: ".chip b" });
    expect(chip).toBeInTheDocument();
    // The result count is the server's (rows that contain "12"), with "of all" the unfiltered total.
    expect(await screen.findByText(/ · of 60$/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Remove search" }));
    await waitFor(() => expect(window.location.hash).not.toContain("q="));
    await waitFor(() => expect(apiCalls(api, c).at(-1)?.params.get("q")).toBeNull());
  });

  it("combines with the sort and with paging, and never drops q between pages", async () => {
    const api = serverOf(c);
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/#q=re");
    render(c.element());
    await screen.findAllByRole("row");
    expect(box()).toHaveValue("re");

    await user.click(within(screen.getByRole("columnheader", { name: c.header.name })).getByRole("button"));
    await waitFor(() => expect(apiCalls(api, c).at(-1)?.params.get("sort")).toBe(c.header.sort));
    // The sort restarts the list; q is still sent.
    expect(apiCalls(api, c).at(-1)?.params.get("q")).toBe("re");
    expect(apiCalls(api, c).at(-1)?.params.get("cursor")).toBeNull();

    await user.click(await screen.findByRole("button", { name: "Next page" }));
    await waitFor(() => expect(apiCalls(api, c).at(-1)?.params.get("cursor")).toBe("25"));
    const second = apiCalls(api, c).at(-1);
    expect(second?.params.get("q")).toBe("re");
    expect(second?.params.get("sort")).toBe(c.header.sort);
    expect(window.location.hash).toContain("q=re");
    expect(window.location.hash).toContain("page=2");
  });

  it("is found again, with its filter, sort and page, when the list is opened from the address it left", async () => {
    const api = serverOf(c);
    const filter = c.filter;
    const filterPart = filter ? `&${filter.name}=${filter.value}` : "";
    window.history.replaceState(null, "", `/#q=re&sort=${encodeURIComponent(c.header.sort)}&page=2${filterPart}`);
    render(c.element());
    await screen.findAllByRole("row");

    expect(box()).toHaveValue("re");
    const asked = apiCalls(api, c).at(-1);
    expect(asked?.params.get("q")).toBe("re");
    expect(asked?.params.get("sort")).toBe(c.header.sort);
    if (filter) expect(asked?.params.get(filter.param)).toBe(filter.sent);
    // Page 2 is reached through the cursor trail, and the search is part of every request on it. (The one request
    // without q reads the unfiltered total for "of N".)
    const withCursor = apiCalls(api, c).filter((call) => call.params.get("cursor") !== null);
    expect(withCursor.length).toBeGreaterThan(0);
    for (const call of withCursor) expect(call.params.get("q")).toBe("re");
    expect(apiCalls(api, c).filter((call) => call.params.get("q") === null).every((call) => call.params.get("cursor") === null)).toBe(true);
  });

  it("offers the search without a debounce surprise: clearing it by chip restores the unfiltered list", async () => {
    const api = serverOf(c);
    window.history.replaceState(null, "", "/#q=re");
    render(c.element());
    await screen.findAllByRole("row");
    await userEvent.setup().click(screen.getByRole("button", { name: "Remove search" }));
    await waitFor(() => expect(apiCalls(api, c).at(-1)?.params.get("q")).toBeNull());
    expect(await screen.findByText(/^60 \w+$/)).toBeInTheDocument();
  });
});
