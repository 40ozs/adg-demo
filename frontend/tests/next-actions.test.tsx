// @vitest-environment jsdom
/**
 * A-7 (F9): the ported table's refusals that used to end without a supported next action now name one, through the
 * seams declared in tests/parity/seams.ts. The parity suite proves nothing else in the ported modules moved.
 */
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ListView } from "@/components/table/ListView";
import { SortableTable } from "@/components/SortableTable";
import { textValue } from "@/lib/table/sort";

type Item = { id: string; colour: string | null };
type Page = { items: Item[]; total: number | null; next_cursor: string | null };
const ITEMS: Item[] = Array.from({ length: 30 }, (_, i) => ({ id: `i${String(i).padStart(2, "0")}`, colour: i % 2 ? "teal" : "amber" }));

const pages = (total: number | null, drift = false) =>
  vi.fn((_q: unknown, cursor: string | null, limit: number) => {
    const at = Number(cursor ?? 0);
    return Promise.resolve<Page>({
      items: ITEMS.slice(at, at + limit),
      total: drift && at > 0 ? 31 : total,
      next_cursor: at + limit < ITEMS.length ? String(at + limit) : null,
    });
  });

function List({ fetch, clock }: { fetch: ReturnType<typeof pages>; clock?: string | null }) {
  return (
    <ListView<Item, Page>
      what="items"
      noun="item"
      fetch={fetch}
      urlPrefix=""
      idOf={(x) => x.id}
      walkLimit={10}
      {...(clock === undefined ? {} : { clockOf: () => clock })}
      table={{
        prefsKey: "ebm.test.table.next.v1",
        columns: [
          { id: "id", label: "Id", mandatory: true, sortKey: "id", cell: (x) => x.id },
          clock === undefined
            ? { id: "colour", label: "Colour", sortValue: (x: Item) => textValue(x.colour), cell: (x: Item) => x.colour }
            : { id: "left", label: "Time left", sortNeedsClock: true, sortValue: (x: Item, c: unknown) => (c === null ? null : textValue(x.colour)), cell: (x: Item) => x.colour },
        ],
      }}
      renderLoading={() => <p>Loading items</p>}
      renderError={(e) => <p role="alert">{String(e)}</p>}
    />
  );
}

// Every page names another: longer than the walk reads (walkLimit 10 x 50 pages).
const endless = () =>
  vi.fn((_q: unknown, cursor: string | null) =>
    Promise.resolve<Page>({ items: [{ id: `x${cursor ?? "0"}`, colour: "teal" }], total: 1e9, next_cursor: String(Number(cursor ?? 0) + 1) }),
  );

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.clear();
});

describe("a browser-side sort that is refused names what to do next", () => {
  it.each([
    ["the list is too long", endless, "#sort=colour", "Search or filter to a shorter list, then sort again."],
    ["the list reports no size", () => pages(null), "#sort=colour", "Search or filter to a shorter list, then sort again."],
    ["the list changed while it was read", () => pages(30, true), "#sort=colour", "Try again, or search or filter first so less has to be read."],
  ])("when %s", async (_what, make, hash, action) => {
    window.history.replaceState(null, "", `/${hash}`);
    render(<List fetch={make()} />);
    const notice = await screen.findByText("Sort not applied.", {}, { timeout: 10_000 });
    expect(notice.parentElement).toHaveTextContent(action);
    expect(notice.parentElement).toHaveTextContent("The previous order is kept.");
  });

  it("when the response carries no clock", async () => {
    window.history.replaceState(null, "", "/#sort=left");
    render(<List fetch={pages(30)} clock={null} />);
    const notice = await screen.findByText("Sort not applied.");
    expect(notice.parentElement).toHaveTextContent("Choose another order from the Sort menu, or reload the page.");
    await waitFor(() => {
      expect(window.location.hash).toBe("");
    });
  });
});

describe("a table that may not be the whole set", () => {
  const rows = ITEMS.slice(0, 3).map((x) => ({ key: x.id, sort: [x.id], cells: [x.id] }));

  it("says what to do when the caller names one, and the old text alone when it does not", () => {
    const { rerender } = render(<SortableTable id="cut" caption="Cut" complete={false} columns={[{ label: "Id" }]} rows={rows} />);
    const note = screen.getByText(/Not sortable: this answer is as long as the API/);
    expect(note.textContent).toBe("Not sortable: this answer is as long as the API's limit, so it may not be the whole set. Shown in the order the API gave.");
    rerender(<SortableTable id="cut" caption="Cut" complete={false} nextAction="Narrow the question." columns={[{ label: "Id" }]} rows={rows} />);
    expect(screen.getByText(/Not sortable/)).toHaveTextContent("Shown in the order the API gave. Narrow the question.");
  });
});
