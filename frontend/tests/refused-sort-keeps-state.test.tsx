// @vitest-environment jsdom
/**
 * A-7: a refused sort keeps the previous order, filters and page, for each list kind: a plain list, an evaluated-access
 * list, a membership list and /changes (the search page's refused sort is in search-page.test.tsx: the term and the
 * results stay, in name order). For each, the reader is on page 2 under a filter and a search; the sort is refused;
 * the rows are still page 2's, the address still holds filter, search and page, and holds no sort.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ResourcePrincipalsList } from "@/components/lists/AccessLists";
import { ChangesList } from "@/components/lists/ChangesList";
import { EffectiveMembersList } from "@/components/lists/MembershipLists";
import { DirectoriesList } from "@/components/lists/ResourceLists";
import type { ChangeView } from "@/lib/contracts";
import type { ReportingClock } from "@/lib/clock";
import { principal, resourceSummary, rights } from "./factories";
import { envelope, mockApi, pageOf, type Recorded } from "./list-support";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const CLOCK: ReportingClock = { now: new Date("2026-09-15T00:00:00Z"), reference: "15 September 2026", basis: "dataset" };
const PAGE_ONE = ["alpha", "bravo"];
const PAGE_TWO = ["charlie", "delta"];

const header = (name: RegExp) => within(screen.getByRole("columnheader", { name })).getByRole("button");
const shown = () => screen.getAllByRole("row").slice(1).map((row) => row.textContent ?? "");
const names = (rows: string[]) => rows.map((text) => [...PAGE_ONE, ...PAGE_TWO].find((n) => text.toLowerCase().includes(n)));

const holder = (name: string) => ({ principal: principal({ key: `S-1-5-21-1-2-3-${name}`, sid: `S-1-5-21-1-2-3-${name}`, display_name: name }), access: true, outcome: "granted", rights: rights(), certainty: "certain", limiting_layer: "ntfs", conditions: [], via: [] });
const member = (name: string) => ({ principal: principal({ key: `S-1-5-21-1-2-3-${name}`, sid: `S-1-5-21-1-2-3-${name}`, display_name: name }), depth: 1, path: [], path_principals: [], edge_kinds: [], via_foreign_security_principal: false });
const change = (name: string): ChangeView => ({
  kind: "ntfs_ace",
  key: `\\\\fs01\\${name}|S-1-1-0|allow`,
  action: "modified",
  significance: "security",
  direction: "broadened",
  severity: "high",
  reasons: ["Everyone was granted access."],
  rule_ids: ["ace.allow.broad"],
  at: "2026-09-14T09:00:00Z",
  window: { after: "2026-09-13T09:00:00Z", at_or_before: "2026-09-14T09:00:00Z", is_exact: false, duration_seconds: 86_400 },
  reconstructed: false,
  subject: { container_kind: "ntfs_resource", container_key: `\\\\fs01\\${name}`, related_kind: "principal", related_key: "S-1-1-0" },
  before: null,
  after: { present: true, valid_from: "2026-09-14T09:00:00Z", last_seen_at: "2026-09-14T09:00:00Z", valid_to: null, origin: "observed", opened_by_run_id: "r1", last_seen_run_id: "r1", state: { trustee_key: "S-1-1-0" } },
  deltas: [],
  edit: null,
});

interface Kind {
  readonly kind: string;
  readonly element: () => React.ReactElement;
  /** The address the reader arrives with: a filter, a search where the list has one, and a narrowing. */
  readonly start: string;
  /** Request parameters that must still ride on the refused request and on the rows that stay. */
  readonly kept: Readonly<Record<string, string>>;
  readonly path: (call: Recorded) => boolean;
  readonly body: (names: string[], page: Record<string, unknown>) => unknown;
  readonly column: RegExp;
  readonly refusal: { readonly code: string; readonly details: unknown[] };
  /** Fragment parts that must survive. */
  readonly hash: readonly string[];
}

const SUMMARY = { window_from: "2026-08-16T00:00:00.000Z", window_to: "2026-09-15T00:00:00.000Z", total: 60, returned: 60, excluded: 0, highest_severity: "high", reconstructed: 0, truncated: false, by_action: { modified: 60 }, by_significance: { security: 60 }, by_severity: { high: 60 }, by_kind: { ntfs_ace: 60 } };

const KINDS: Kind[] = [
  {
    kind: "plain list (Directories)",
    element: () => <DirectoriesList />,
    start: "#acl_boundary=true&q=fin",
    kept: { acl_boundary: "true", q: "fin" },
    path: (c) => c.path === "/api/v1/directories",
    body: (n, page) => pageOf(n.map((name) => resourceSummary({ key: name, path: `\\\\FS01\\${name}` })), page),
    column: /^Entries/,
    refusal: { code: "sort_not_available", details: [{ field: "sort", issue: "not_offered" }] },
    hash: ["acl_boundary=true", "q=fin", "page=2"],
  },
  {
    kind: "evaluated-access list (who reaches a directory)",
    element: () => <ResourcePrincipalsList resourceKey={"\\\\fs01\\finance"} />,
    start: "#members=users",
    kept: { members: "users" },
    path: (c) => c.path.endsWith("/principals"),
    body: (n, page) => ({ resource: null, share: null, access_path: "remote_smb", enumeration: { complete: true, trustees_truncated: false, unenumerable_trustees: [] }, findings: [], ...pageOf(n.map(holder), page) }),
    column: /^Access/,
    refusal: { code: "sort_not_available", details: [{ field: "sort", issue: "candidate_limit", limit: "time_budget", cap: 5000, candidates: 4200, budget_seconds: 8, narrowing: ["members=users"] }] },
    hash: ["members=users", "page=2"],
  },
  {
    kind: "membership list (effective members)",
    element: () => <EffectiveMembersList groupKey="S-1-5-21-1-2-3-1201" />,
    start: "#include=all",
    kept: { include: "all" },
    path: (c) => c.path.endsWith("/effective-members"),
    body: (n, page) => ({ ...pageOf(n.map(member), page), traversal: { complete: false, limits: {}, depth_reached: 1, nodes_visited: 3, edges_read: 3, truncation: ["nodes"] }, cycles: [] }),
    column: /^Shortest chain/,
    refusal: { code: "sort_not_available", details: [{ field: "sort", issue: "truncated" }] },
    hash: ["include=all", "page=2"],
  },
  {
    kind: "/changes",
    element: () => <ChangesList clock={CLOCK} />,
    start: "#days=30&show=all&q=fin",
    kept: { q: "fin" },
    path: (c) => c.path === "/api/v1/changes",
    body: (n, page) => ({
      filters: { window_from: "2026-08-16T00:00:00.000Z", window_to: "2026-09-15T00:00:00.000Z", scope_target: null, scope_key: null, kinds: null, actions: ["added", "modified", "removed"], significance: ["security", "undetermined"], min_severity: "info" },
      changes: n.map(change),
      edits: [],
      page: pageOf(n, page).page,
      scanned: n.length,
      scan_exhausted: false,
    }),
    column: /^Severity/,
    refusal: { code: "sort_not_available", details: [{ field: "sort", issue: "window_too_large", narrowing: ["a shorter from/to window"] }] },
    hash: ["days=30", "show=all", "q=fin", "page=2"],
  },
];

beforeEach(() => {
  window.history.replaceState(null, "", "/x");
});

describe.each(KINDS)("$kind", (k) => {
  it("keeps the previous order, filters, search and page when a sort is refused", async () => {
    window.history.replaceState(null, "", `/x${k.start}`);
    const api = mockApi((call) => {
      if (!k.path(call)) return SUMMARY;
      const sort = call.params.get("sort");
      const defaultSorts = [null, "path", "key", "depth", "-at"];
      if (!defaultSorts.includes(sort)) return envelope(k.refusal.code, 422, k.refusal.details);
      const second = call.params.get("cursor") === "c2";
      return k.body(second ? PAGE_TWO : PAGE_ONE, { next_cursor: second ? null : "c2", total: 60 });
    });
    const user = userEvent.setup();
    render(k.element());
    await screen.findAllByRole("row");
    expect(names(shown())).toEqual(PAGE_ONE);

    await user.click(await screen.findByRole("button", { name: "Next page" }));
    await waitFor(() => expect(names(shown())).toEqual(PAGE_TWO));
    for (const part of k.hash) expect(window.location.hash).toContain(part);
    const before = api.calls.length;

    await user.click(header(k.column));
    await screen.findByText("Sort not applied.");

    // The refused request itself carried the filters and the search: it asked about the same view.
    const refused = api.calls.slice(before).find((c) => k.path(c) && ![null, "path", "key", "depth", "-at"].includes(c.params.get("sort")));
    expect(refused).toBeDefined();
    for (const [name, value] of Object.entries(k.kept)) expect(refused?.params.get(name), name).toBe(value);
    // A new sort asks for its first page; the refusal puts the reader back on page 2 of the order they had.
    expect(refused?.params.get("cursor")).toBeNull();

    // Nothing the reader had moved: the rows, the address, and no sort in it.
    expect(names(shown())).toEqual(PAGE_TWO);
    for (const part of k.hash) expect(window.location.hash).toContain(part);
    expect(window.location.hash).not.toMatch(/sort=/);
    // It is a refusal of the order only: no read error replaced the table.
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });
});
