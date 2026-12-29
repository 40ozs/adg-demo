// @vitest-environment jsdom
/**
 * Frontend and API ordering equivalence, one case per server key family (BRIEF-F2): the list sends the column's key and
 * its direction, and renders the rows in the order the server answered, never reordering them. The stub answers with a
 * fixed order that no browser-side comparison of the column would produce, so a client that sorted would fail.
 *
 * Families (SORT-KEYS.csv "order"): case-insensitive text, numeric, chronological, boolean, SID sub-authorities, the
 * canonical ACE order, an enumerated rank, an access mask. Each is exercised on a real list binding.
 */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NtfsAclList, ShareAclList } from "@/components/lists/AclLists";
import { PrincipalsList } from "@/components/lists/PrincipalsList";
import { ServersList } from "@/components/lists/ResourceLists";
import { ScanRunsList } from "@/components/lists/ScanRunsList";
import type { ScanRunSummary, ServerSummary } from "@/lib/contracts";
import { ntfsAce, principal, shareAce } from "./factories";
import { mockApi, pageOf } from "./list-support";

const server = (name: string, over: Partial<ServerSummary> = {}): ServerSummary => ({
  key: name.toLowerCase(),
  name,
  dns_host_name: null,
  netbios_name: null,
  computer_sid: null,
  domain_sid: null,
  is_domain_member: null,
  operating_system: null,
  share_count: 0,
  ...over,
});
const run = (id: string, over: Partial<ScanRunSummary> = {}): ScanRunSummary => ({
  run_id: id,
  status: "succeeded",
  incremental: false,
  started_at: "2026-09-12T10:00:00Z",
  completed_at: null,
  collector: "acl",
  collector_host: id,
  method: "smb",
  collector_version: null,
  target: null,
  mode: "full",
  batch_count_received: 1,
  observation_count_applied: 1,
  error_count: 0,
  downgrade_reason: null,
  ...over,
});

const header = (name: RegExp) => within(screen.getByRole("columnheader", { name })).getByRole("button");
/** The first cell of each body row (the row header where the column is mandatory), as text. */
const firstColumn = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => (within(row).queryAllByRole("rowheader")[0] ?? within(row).getAllByRole("cell")[0])?.textContent ?? "");

interface Case {
  readonly family: string;
  readonly render: () => React.ReactElement;
  readonly body: unknown;
  /** The column header to click, the sort the request must carry, and the order the server answered in. */
  readonly column: RegExp;
  readonly sent: string;
  readonly order: readonly string[];
  /** Which column the order is read from (default the first). */
  readonly read?: () => string[];
}

const cases: Case[] = [
  {
    family: "text, case-insensitive",
    render: () => <ServersList />,
    body: pageOf([server("bravo"), server("Alpha"), server("charlie")]),
    column: /^Server/,
    sent: "name",
    order: ["bravo", "Alpha", "charlie"],
  },
  {
    family: "numeric",
    render: () => <ServersList />,
    body: pageOf([server("a", { share_count: 3 }), server("b", { share_count: 12 }), server("c", { share_count: 2 })]),
    column: /^Shares/,
    sent: "-share_count",
    order: ["a", "b", "c"],
  },
  {
    family: "chronological",
    render: () => <ScanRunsList />,
    body: pageOf([run("r1", { started_at: "2026-09-12T10:00:00Z" }), run("r2", { started_at: "2026-09-01T10:00:00Z" }), run("r3", { started_at: "2026-09-20T10:00:00Z" })]),
    column: /^Started/,
    // The list opens on newest first; the first click on the active column flips it.
    sent: "started_at",
    order: ["2026-09-12 10:00:00 UTC", "2026-09-01 10:00:00 UTC", "2026-09-20 10:00:00 UTC"],
  },
  {
    family: "boolean (false before true)",
    render: () => <ServersList />,
    body: pageOf([server("a", { is_domain_member: true }), server("b", { is_domain_member: false }), server("c")]),
    column: /^Domain member/,
    sent: "is_domain_member",
    order: ["a", "b", "c"],
  },
  {
    family: "SID sub-authorities",
    render: () => <PrincipalsList kind="users" />,
    body: pageOf([
      { ...principal({ key: "S-1-5-21-1-2-3-1100", sid: "S-1-5-21-1-2-3-1100", display_name: "ten" }), direct_member_count: 0, direct_group_count: 0 },
      { ...principal({ key: "S-1-5-21-1-2-3-999", sid: "S-1-5-21-1-2-3-999", display_name: "nine" }), direct_member_count: 0, direct_group_count: 0 },
    ]),
    column: /^SID/,
    sent: "sid",
    order: ["ten", "nine"],
  },
  {
    family: "enumerated rank",
    render: () => <ScanRunsList />,
    body: pageOf([run("r1", { status: "succeeded" }), run("r2", { status: "failed" }), run("r3", { status: "partial" })]),
    column: /^Status/,
    sent: "status",
    // Worst-first would put "failed" before "succeeded"; the server answered otherwise, and the list shows that.
    order: ["succeeded", "failed", "partial"],
    read: () => screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[2]?.textContent ?? ""),
  },
  {
    family: "canonical ACE order",
    render: () => <ShareAclList shareKey="fs01|finance" />,
    body: { kind: "raw_smb_acl", share_key: "fs01|finance", share: null, page: pageOf([]).page, entries: [shareAce({ ace_key: "x", order_index: 2, trustee: principal({ key: "k1", sid: "S-1-1-0", display_name: "Zed" }) }), shareAce({ ace_key: "y", order_index: 0, trustee: principal({ key: "k2", sid: "S-1-1-1", display_name: "Amy" }) })] },
    column: /^#/,
    sent: "-order_index",
    order: ["Zed", "Amy"],
  },
  {
    family: "access mask",
    render: () => <NtfsAclList tableId="ntfs-acl" path="/api/v1/resources/r1/acl" />,
    body: { kind: "raw_ntfs_acl", resource_key: "r1", resource: null, acl_hash: null, page: pageOf([]).page, entries: [ntfsAce({ ace_key: "m1", access_mask: 0x1f01ff, trustee: principal({ key: "k1", sid: "S-1-1-0", display_name: "Zed" }) }), ntfsAce({ ace_key: "m2", access_mask: 0x120089, trustee: principal({ key: "k2", sid: "S-1-1-1", display_name: "Amy" }) })] },
    column: /^Mask/,
    sent: "access_mask",
    order: ["Zed", "Amy"],
  },
];

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("the list renders the server's order and sends the column's key", () => {
  it.each(cases)("$family", async (c) => {
    const api = mockApi(() => c.body);
    render(c.render());
    await screen.findAllByRole("row");
    await vi.waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(1));

    await userEvent.setup().click(header(c.column));

    await vi.waitFor(() => expect(api.last().params.get("sort")).toBe(c.sent));
    await vi.waitFor(() => expect((c.read ?? firstColumn)().length).toBe(c.order.length));
    const shown = (c.read ?? firstColumn)();
    // Read through the column's own cell text: the order is exactly what the server answered.
    expect(shown.map((text) => c.order.find((o) => text.includes(o)) ?? text)).toEqual([...c.order]);
  });
});
