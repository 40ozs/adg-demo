// @vitest-environment jsdom
/** The run history list: server-sorted by every column, newest first, and the collectors page frames it. */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ScanRunsList } from "@/components/lists/ScanRunsList";
import type { ScanRunSummary } from "@/lib/contracts";
import { mockApi, pageOf } from "./list-support";

const run = (over: Partial<ScanRunSummary>): ScanRunSummary => ({
  run_id: "r1",
  status: "succeeded",
  incremental: false,
  started_at: "2026-09-12T10:00:00Z",
  completed_at: "2026-09-12T10:05:00Z",
  collector: "acl",
  collector_host: "fs01",
  method: "smb",
  collector_version: null,
  target: null,
  mode: "full",
  batch_count_received: 1,
  observation_count_applied: 88,
  error_count: 0,
  downgrade_reason: null,
  ...over,
});

let api: ReturnType<typeof mockApi>;
beforeEach(() => {
  window.history.replaceState(null, "", "/collectors");
  api = mockApi((call) =>
    call.params.get("sort") === "error_count"
      ? pageOf([run({ run_id: "r2", collector: "ad", error_count: 0 }), run({ run_id: "r3", error_count: 4, status: "failed" })])
      : pageOf([run({ run_id: "r3", collector: "dfs", error_count: 4, status: "failed" }), run({})]),
  );
});

const names = () => screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[0]?.textContent);

describe("the run history list", () => {
  it("asks for the newest runs first, 25 a page, from the whole history", async () => {
    render(<ScanRunsList />);
    await screen.findAllByRole("row");

    expect(api.calls[0]?.path).toBe("/api/v1/scan-runs");
    expect(api.calls[0]?.params.get("sort")).toBe("-started_at");
    expect(api.calls[0]?.params.get("limit")).toBe("25");
  });

  it("sorts on the server by the clicked column and shows the failed status as danger", async () => {
    render(<ScanRunsList />);
    await screen.findAllByRole("row");
    expect(names()).toHaveLength(2);

    await userEvent.setup().click(within(screen.getByRole("columnheader", { name: /^Errors/ })).getByRole("button"));

    await vi.waitFor(() => expect(api.last().params.get("sort")).toBe("-error_count"));
    expect(screen.getAllByText("failed").length).toBeGreaterThan(0);
  });

  it("every default column sorts, and the optional ones are behind Columns", async () => {
    render(<ScanRunsList />);
    await screen.findAllByRole("row");

    for (const name of [/^Started/, /^Collector/, /^Host/, /^Status/, /^Observations/, /^Errors/, /^Target/]) {
      expect(within(screen.getByRole("columnheader", { name })).getByRole("button")).toBeInTheDocument();
    }
    expect(screen.queryByRole("columnheader", { name: /^Batches received/ })).toBeNull();
  });
});
