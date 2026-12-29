// @vitest-environment jsdom
/**
 * Ordering equivalence for the key families lane B2 added, and refusal of the ones the server cannot order (BRIEF-F4).
 *
 * Each list below sends the column's key and direction to the server and renders the rows in the order the server
 * answered: the stub answers in an order no browser comparison of the column would produce, so a client that sorted
 * the page would fail. The access lists run the unchanged engine on the server ("evaluate-all"); past its candidate cap
 * or its time budget the server refuses the sort, and the list keeps its order and page and says why and how to narrow.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AlertEventsList } from "@/components/lists/AlertsList";
import { ReachList, ResourcePrincipalsList } from "@/components/lists/AccessLists";
import { ErrorGroupsList } from "@/components/lists/ErrorGroupsList";
import { EffectiveGroupsList, TrusteeSharesList } from "@/components/lists/MembershipLists";
import type { ReportingClock } from "@/lib/clock";
import { principal, rights } from "./factories";
import { envelope, mockApi, pageOf, type Recorded } from "./list-support";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const CLOCK: ReportingClock = { now: new Date("2026-09-15T00:00:00Z"), reference: null, basis: "dataset" };
const header = (name: RegExp) => within(screen.getByRole("columnheader", { name })).getByRole("button");
const firstCells = () => screen.getAllByRole("row").slice(1).map((row) => (within(row).queryAllByRole("rowheader")[0] ?? within(row).getAllByRole("cell")[0])?.textContent ?? "");

const event = (id: string) => ({ event_id: id, transition: id, suppression_reason: null, notified: true, folds: 1, summary: id, occurred_at: "2026-09-14T09:00:00Z", recorded_at: "2026-09-14T09:00:01Z", payload_digest: "d", source_run_id: null, source_evaluation_id: null });
const group = (code: string) => ({ code, count: 1, collectors: ["acl"], latest_occurred_at: "2026-09-14T09:00:00Z", sample_targets: [], is_widespread: false });
const member = (name: string) => ({ principal: principal({ key: `S-1-5-21-1-2-3-${name}`, sid: `S-1-5-21-1-2-3-${name}`, display_name: name }), depth: 1, path: [], path_principals: [], edge_kinds: [], via_foreign_security_principal: false });
const reach = (name: string) => ({
  resource: { key: `\\\\fs01\\${name}`, path: `\\\\FS01\\${name}`, share_key: null, observed: true, owner_sid: null, dacl_present: true, dacl_protected: false, is_acl_boundary: true },
  share: null,
  access: true,
  outcome: "granted",
  rights: rights(),
  certainty: "certain",
  limiting_layer: "ntfs",
  conditions: [],
});
const holder = (name: string) => ({ principal: principal({ key: `S-1-5-21-1-2-3-${name}`, sid: `S-1-5-21-1-2-3-${name}`, display_name: name }), access: true, outcome: "granted", rights: rights(), certainty: "certain", limiting_layer: "ntfs", conditions: [], via: [] });

const TOKEN = { subject: principal(), assumption: "authenticated_user", access_path: "remote_smb", membership_complete: true, entries: [] };
const NAMES = ["zulu", "alpha", "mike"];

interface Case {
  readonly family: string;
  readonly path: string;
  readonly element: () => React.ReactElement;
  readonly body: (names: string[]) => unknown;
  readonly column: RegExp;
  readonly sent: string;
}

const CASES: Case[] = [
  {
    family: "alert events (flag)",
    path: "/api/v1/alerts/a1",
    element: () => <AlertEventsList alertKey="a1" clock={CLOCK} />,
    body: (n) => ({ events: n.map(event), events_page: pageOf(n).page }),
    column: /^Delivered/,
    sent: "notified",
  },
  {
    family: "error groups (text)",
    path: "/api/v1/collection/operations",
    element: () => <ErrorGroupsList />,
    body: (n) => ({ errors: n.map(group), errors_page: pageOf(n).page }),
    column: /^Collectors/,
    sent: "collectors",
  },
  {
    family: "effective memberships (chain)",
    path: "/api/v1/principals/S-1-5-21-1-2-3-1104/groups",
    element: () => <EffectiveGroupsList principalKey="S-1-5-21-1-2-3-1104" />,
    body: (n) => ({ ...pageOf(n.map(member)), traversal: { complete: true, limits: {}, depth_reached: 1, nodes_visited: 3, edges_read: 3, truncation: [] }, cycles: [] }),
    column: /^Shortest chain/,
    sent: "chain",
  },
  {
    family: "evaluate-all, verdict",
    path: "/api/v1/access/principals/S-1-5-21-1-2-3-1104/resources",
    element: () => <ReachList principalKey="S-1-5-21-1-2-3-1104" subject="directory" />,
    body: (n) => ({ subject: principal(), access_path: "remote_smb", token: TOKEN, ...pageOf(n.map(reach)) }),
    column: /^Access/,
    sent: "access",
  },
  {
    family: "evaluate-all, rights mask",
    path: "/api/v1/access/principals/S-1-5-21-1-2-3-1104/resources",
    element: () => <ReachList principalKey="S-1-5-21-1-2-3-1104" subject="directory" />,
    body: (n) => ({ subject: principal(), access_path: "remote_smb", token: TOKEN, ...pageOf(n.map(reach)) }),
    column: /^Rights/,
    sent: "rights",
  },
  {
    family: "evaluate-all, narrower layer",
    path: "/api/v1/access/principals/S-1-5-21-1-2-3-1104/resources",
    element: () => <ReachList principalKey="S-1-5-21-1-2-3-1104" subject="directory" />,
    body: (n) => ({ subject: principal(), access_path: "remote_smb", token: TOKEN, ...pageOf(n.map(reach)) }),
    column: /^Narrower layer/,
    sent: "layer",
  },
  {
    family: "evaluate-all, who reaches a directory",
    path: "/api/v1/access/resources/%5C%5Cfs01%5Cfinance/principals",
    element: () => <ResourcePrincipalsList resourceKey={"\\\\fs01\\finance"} />,
    body: (n) => ({ resource: reach("x").resource, share: null, access_path: "remote_smb", enumeration: { complete: true, trustees_truncated: false, unenumerable_trustees: [] }, findings: [], ...pageOf(n.map(holder)) }),
    column: /^Access/,
    sent: "access",
  },
];

const callsFor = (api: { calls: Recorded[] }, path: string) => api.calls.filter((c) => decodeURIComponent(c.path) === decodeURIComponent(path));

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

describe.each(CASES)("$family", (c) => {
  it("sends the column's key and renders the server's order", async () => {
    const api = mockApi((call) => (decodeURIComponent(call.path) === decodeURIComponent(c.path) ? c.body(NAMES) : {}));
    const user = userEvent.setup();
    render(c.element());
    await screen.findAllByRole("row");
    await user.click(header(c.column));
    await waitFor(() => expect(callsFor(api, c.path).at(-1)?.params.get("sort")).toBe(c.sent));
    const shown = firstCells().map((text) => NAMES.find((n) => text.toLowerCase().includes(n)));
    expect(shown).toEqual(NAMES);
  });
});

describe("evaluate-all refusals", () => {
  const refuse = (details: Record<string, unknown>) =>
    mockApi((call) =>
      call.params.get("sort") === "access"
        ? envelope("sort_not_available", 422, [{ field: "sort", issue: "candidate_limit", ...details }])
        : { subject: principal(), access_path: "remote_smb", token: TOKEN, ...pageOf(NAMES.map(reach), { next_cursor: call.params.get("cursor") === null ? "25" : null, total: 60 }) },
    );

  it("over the candidate cap keeps the order and the page, and names the cap, the count and the narrowing", async () => {
    refuse({ limit: "cap", cap: 2000, candidates: 5300, narrowing: ["name one server", "choose one share"] });
    const user = userEvent.setup();
    render(<ReachList principalKey="S-1-5-21-1-2-3-1104" subject="directory" />);
    await screen.findAllByRole("row");
    await user.click(await screen.findByRole("button", { name: "Next page" }));
    await waitFor(() => expect(window.location.hash).toContain("page=2"));

    await user.click(header(/^Access/));

    expect(await screen.findByText(/cannot order this list by that column/)).toBeInTheDocument();
    expect(screen.getByText(/more candidates than the limit allows \(limit 2,000, 5,300 found\)/)).toBeInTheDocument();
    expect(screen.getByText(/name one server; choose one share/)).toBeInTheDocument();
    expect(screen.getByText(/previous order and page are kept/i)).toBeInTheDocument();
    expect(window.location.hash).toContain("page=2");
    expect(window.location.hash).not.toContain("sort=access");
    expect(firstCells().map((text) => NAMES.find((n) => text.toLowerCase().includes(n)))).toEqual(NAMES);
  });

  it("over the time budget says time ran out, not only that the cap was passed", async () => {
    refuse({ limit: "time_budget", cap: 2000, candidates: 900, narrowing: ["name one share"] });
    const user = userEvent.setup();
    render(<ReachList principalKey="S-1-5-21-1-2-3-1104" subject="directory" />);
    await screen.findAllByRole("row");
    await user.click(header(/^Access/));
    expect(await screen.findByText(/ran out of time/)).toBeInTheDocument();
    expect(screen.getByText(/name one share/)).toBeInTheDocument();
  });

  it("a truncated effective-membership walk refuses any order but the default, and says it was cut off", async () => {
    mockApi((call) =>
      call.params.get("sort") === "chain"
        ? envelope("sort_not_available", 422, [{ field: "sort", issue: "truncated" }])
        : { ...pageOf(NAMES.map(member), { total_kind: "lower_bound", truncation: "The traversal stopped at its node limit." }), traversal: { complete: false, limits: {}, depth_reached: 1, nodes_visited: 3, edges_read: 3, truncation: ["nodes"] }, cycles: [] },
    );
    const user = userEvent.setup();
    render(<EffectiveGroupsList principalKey="S-1-5-21-1-2-3-1104" />);
    await screen.findAllByRole("row");
    expect(screen.getByText(/The traversal stopped at its node limit/)).toBeInTheDocument();
    await user.click(header(/^Shortest chain/));
    expect(await screen.findByText(/no complete ordering by it exists/)).toBeInTheDocument();
    expect(firstCells().map((text) => NAMES.find((n) => text.toLowerCase().includes(n)))).toEqual(NAMES);
  });
});

describe("trustee shares: ordering the entries inside each share", () => {
  it("sends ace_sort for the chosen order and leaves the share order to the server", async () => {
    const share = (k: string) => ({ share_key: `fs01|${k}`, share: null, aces: [] });
    const api = mockApi(() => ({ kind: "raw_smb_acl", trustee: principal(), scope: "sid", ...pageOf(["zulu", "alpha"].map(share)) }));
    const user = userEvent.setup();
    render(<TrusteeSharesList principalKey="S-1-5-21-1-2-3-1104" />);
    await screen.findAllByRole("row");
    const select = screen.getByRole("combobox", { name: "Order entries by" });
    const choices = within(select).getAllByRole("option").map((o) => o.getAttribute("value"));
    expect(choices.length).toBeGreaterThan(1);
    const pick = choices.find((v) => v !== "" && v !== null) as string;
    await user.selectOptions(select, pick);
    await waitFor(() => expect(api.calls.at(-1)?.params.has("ace_sort")).toBe(true));
    // The shares keep the server's order; the entry order is a separate request parameter.
    expect(api.calls.at(-1)?.params.get("sort")).toBe("share");
    expect(window.location.hash).toContain("entries=");
  });
});
