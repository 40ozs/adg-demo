// @vitest-environment jsdom
/**
 * What a list does with the server's sort and paging contract (PLAN section 1): a refused sort keeps the previous order
 * and page and shows the server's reason and narrowing; an invalid or stale cursor says "Link corrected" and restarts;
 * a lower bound is "at least N" with its reason and no page count; an exact total gives page counts; and a sort the
 * server never refused is the only one the list ever shows.
 */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ServersList } from "@/components/lists/ResourceLists";
import type { ServerSummary } from "@/lib/contracts";
import { envelope, mockApi, pageOf } from "./list-support";

const server = (name: string): ServerSummary => ({
  key: name,
  name,
  dns_host_name: null,
  netbios_name: null,
  computer_sid: null,
  domain_sid: null,
  is_domain_member: null,
  operating_system: null,
  share_count: 1,
});
const header = (name: RegExp) => within(screen.getByRole("columnheader", { name })).getByRole("button");
const names = () => screen.getAllByRole("row").slice(1).map((row) => within(row).getByRole("rowheader").textContent);

beforeEach(() => {
  window.history.replaceState(null, "", "/resources");
});

describe("a refused sort", () => {
  it("keeps the previous order, page and address, and says why and what narrows it", async () => {
    const refusal = envelope("sort_not_available", 422, [
      { field: "sort", issue: "candidate_limit", narrowing: ["pick a smaller share", "add a filter"], cap: 5000, count: 7200 },
    ]);
    mockApi((call) => (call.params.get("sort") === "-share_count" ? refusal : pageOf([server("bravo"), server("alpha")])));
    render(<ServersList />);
    await screen.findByText("bravo");

    await userEvent.setup().click(header(/^Shares/));

    expect(await screen.findByText(/cannot order this list by that column/)).toBeInTheDocument();
    expect(screen.getByText(/limit 5,000, 7,200 found/)).toBeInTheDocument();
    expect(screen.getByText(/pick a smaller share; add a filter/)).toBeInTheDocument();
    expect(names()).toEqual(["bravo", "alpha"]);
    expect(window.location.hash).not.toContain("share_count");
  });
});

describe("a stale or invalid cursor", () => {
  it("restarts at the first page and says the link was corrected", async () => {
    window.history.replaceState(null, "", "/resources#page=3");
    mockApi((call) =>
      call.params.get("cursor") === "x"
        ? envelope("invalid_cursor", 422, [{ field: "cursor", issue: "stale" }])
        : pageOf([server("alpha")], { next_cursor: "x", total: 60 }),
    );
    render(<ServersList />);

    expect(await screen.findByText("Link corrected.")).toBeInTheDocument();
    await vi.waitFor(() => expect(window.location.hash).not.toContain("page="));
    expect(await screen.findByText("alpha")).toBeInTheDocument();
  });
});

describe("totals", () => {
  it("shows page counts only for an exact total", async () => {
    mockApi(() => pageOf([server("alpha")], { next_cursor: "c2", total: 120 }));
    render(<ServersList />);
    await screen.findByText("alpha");

    expect(screen.getByText(/Page 1 of 5/)).toBeInTheDocument();
  });

  it("says at least N, and why, for a lower bound, and offers no page count", async () => {
    mockApi(() =>
      pageOf([server("alpha")], { next_cursor: "c2", total: 40, total_kind: "lower_bound", truncation: "Counting stopped at 40 candidates." }),
    );
    render(<ServersList />);
    await screen.findByText("alpha");

    expect(screen.getByText(/At least 40 servers/)).toBeInTheDocument();
    expect(screen.getByText(/Counting stopped at 40 candidates/)).toBeInTheDocument();
    expect(screen.queryByText(/Page 1 of/)).toBeNull();
  });

  it("names a truncated answer as not the whole answer", async () => {
    mockApi(() => pageOf([server("alpha")], { total: 1, truncation: "Cut at the cap of 100." }));
    render(<ServersList />);
    await screen.findByText("alpha");

    expect(screen.getByText(/Not the whole answer/)).toBeInTheDocument();
  });
});
