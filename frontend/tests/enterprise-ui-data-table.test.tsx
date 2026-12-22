// @vitest-environment jsdom
/**
 * DataTable is a deliberately controlled, hook-free component -- sort/selection logic
 * (table-logic.ts) already has node:test coverage of the math, but nothing proves the
 * table actually wires that logic to a real <table>: that clicking/activating a sort
 * button really updates aria-sort (and, via a controlled harness, row order), and that
 * a selection checkbox really reflects in checked/indeterminate state and really calls
 * back.
 */
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import * as React from "react";

import { DataTable } from "enterprise-ui";
import type { DataTableColumn, DataTableRowKey, SortState } from "enterprise-ui";

type Row = { id: string; name: string };

const ROWS: Row[] = [
  { id: "b", name: "Bravo" },
  { id: "a", name: "Alpha" },
  { id: "c", name: "Charlie" },
];

const COLUMNS: DataTableColumn<Row>[] = [{ key: "name", header: "Name", sortable: true, render: (row) => row.name }];

function SortableHarness() {
  const [sort, setSort] = React.useState<SortState | null>(null);
  const rows = React.useMemo(() => {
    if (!sort) return ROWS;
    const sorted = [...ROWS].sort((a, b) => a.name.localeCompare(b.name));
    return sort.direction === "asc" ? sorted : sorted.reverse();
  }, [sort]);
  return (
    <DataTable
      columns={COLUMNS}
      rows={rows}
      rowKey={(row) => row.id}
      sort={sort}
      onSortChange={setSort}
      caption="People"
    />
  );
}

describe("DataTable sorting", () => {
  it("advances aria-sort none -> ascending -> descending and reorders rows to match", async () => {
    const user = userEvent.setup();
    render(<SortableHarness />);

    const header = screen.getByRole("columnheader", { name: "Name" });
    expect(header).toHaveAttribute("aria-sort", "none");

    await user.click(within(header).getByRole("button"));
    expect(header).toHaveAttribute("aria-sort", "ascending");
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["Alpha", "Bravo", "Charlie"]);

    // The sort button keeps focus after the click; activating it again via the keyboard
    // must advance the state exactly as a mouse click would.
    await user.keyboard("{Enter}");
    expect(header).toHaveAttribute("aria-sort", "descending");
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["Charlie", "Bravo", "Alpha"]);
  });
});

function SelectableHarness() {
  const [selected, setSelected] = React.useState<Set<DataTableRowKey>>(new Set());
  return (
    <DataTable
      columns={COLUMNS}
      rows={ROWS}
      rowKey={(row) => row.id}
      selectable
      selectedKeys={selected}
      onSelectionChange={setSelected}
      selectionLabel={(row) => `Select ${row.name}`}
    />
  );
}

describe("DataTable selection", () => {
  it("reflects a row's checked state in the DOM once onSelectionChange's result flows back in", async () => {
    const user = userEvent.setup();
    render(<SelectableHarness />);

    const rowCheckbox = screen.getByRole("checkbox", { name: "Select Alpha" });
    expect(rowCheckbox).not.toBeChecked();

    await user.click(rowCheckbox);
    expect(rowCheckbox).toBeChecked();
  });

  it("marks select-all indeterminate with a partial selection, and selects every row when activated", async () => {
    const user = userEvent.setup();
    render(<SelectableHarness />);

    await user.click(screen.getByRole("checkbox", { name: "Select Alpha" }));

    const selectAll = screen.getByRole("checkbox", { name: "Select all rows" }) as HTMLInputElement;
    expect(selectAll.indeterminate).toBe(true);
    expect(selectAll.checked).toBe(false);

    await user.click(selectAll);
    expect(screen.getByRole("checkbox", { name: "Select Alpha" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Select Bravo" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Select Charlie" })).toBeChecked();
    expect(selectAll.indeterminate).toBe(false);
  });
});
