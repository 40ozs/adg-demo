// PORT: copied from CSW frontend/src/components/table/ListView.sort.test.tsx @ 0663c96 (sha256 9a8db7f356dad4d27d2072ab2dbb0c44869dfe0aa2fb8168002758ded15d8762).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
// @vitest-environment jsdom
/**
 * Browser-side table sorting (contract §8.4, owner amendment 02): a column with only a typed `sortValue` sorts the
 * complete, proven set; its state lives in the address (a primary table's own keys, an embedded table's prefixed keys),
 * so reload and Back restore it; a sort over a set that cannot be read in full is refused with a notice that says
 * why, keeping the table and its previous order (§8.4.2b), never a partial order; pages of the walked set (25, 50)
 * concatenate to the whole order, and a browser sort with an API filter reads the filtered query.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { sortComplete, textValue } from "@/lib/table/sort";
import { PermissionsProvider } from "@/components/table/permissions";
import { StaticTable } from "@/components/table/DataTable";
import { ListView, type ListViewProps } from "@/components/table/ListView";
import { IncompleteListError } from "@/lib/table/walk";

type Item = { id: string; name: string; colour: string | null };
type Page = { items: Item[]; total: number | null; next_cursor: string | null };
const COLOURS = ["teal", "amber", null, "Blue", "crimson"];
const ITEMS: Item[] = Array.from({ length: 30 }, (_, i) => ({
  id: `i${String(i).padStart(2, "0")}`,
  name: `Item ${String(i).padStart(2, "0")}`,
  colour: COLOURS[i % COLOURS.length]!,
}));

/** The API: no key for colour; `total` may drift between pages to model a list that changed while read. */
function server(drift = false) {
  return vi.fn((_query: Readonly<Record<string, string | undefined>>, cursor: string | null, limit: number) => {
    const at = Number(cursor ?? 0);
    const next = at + limit < ITEMS.length ? String(at + limit) : null;
    const total = drift && at > 0 ? ITEMS.length + 1 : ITEMS.length;
    return Promise.resolve<Page>({ items: ITEMS.slice(at, at + limit), total, next_cursor: next });
  });
}

function List({ prefix = "", hidden = false, fetch = server() }: { prefix?: string; hidden?: boolean; fetch?: ListViewProps<Item, Page>["fetch"] }) {
  return (
    <ListView<Item, Page>
      what="items"
      noun="item"
      fetch={fetch}
      urlPrefix={prefix}
      idOf={(x) => x.id}
      walkLimit={10}
      sorts={[
        { value: "name", label: "Name, A–Z" },
        { value: "-name", label: "Name, Z–A" },
      ]}
      table={{
        prefsKey: `ebm.test.table.sort${prefix}.v1`,
        columns: [
          { id: "name", label: "Name", mandatory: true, sortKey: "name", cell: (x) => x.name },
          {
            id: "colour",
            label: "Colour",
            visible: !hidden,
            sortValue: (x) => textValue(x.colour),
            sortLabels: ["A–Z", "Z–A"],
            cell: (x) => x.colour ?? "Not known",
          },
        ],
      }}
      renderLoading={() => <p>Loading items</p>}
      renderError={(e) => <p role="alert">{e instanceof IncompleteListError ? `incomplete: ${e.reason}` : String(e)}</p>}
    />
  );
}

const firstColours = (n: number) =>
  screen
    .getAllByRole("row")
    .slice(1, n + 1)
    .map((r) => within(r).getAllByRole("cell").at(-1)?.textContent ?? within(r).getByRole("rowheader").textContent);

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  // eslint-disable-next-line no-restricted-properties -- each test starts from the default column choice
  window.localStorage.clear();
});

describe("a column sorted in the browser", () => {
  it("sorts the complete set from its header, says so, and keeps the order in the address", async () => {
    const fetch = server();
    render(<List fetch={fetch} />);
    await screen.findByText("30 items");
    const header = screen.getByRole("columnheader", { name: "Colour" });
    expect(header).toHaveAttribute("aria-sort", "none");
    await userEvent.click(within(header).getByRole("button", { name: "Colour" }));
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Colour" })).toHaveAttribute("aria-sort", "ascending");
    });
    expect(screen.getByRole("note")).toHaveTextContent(
      "Sorted in your browser over all 30 items the query returned, read in full (3 of 3 pages, checked complete).",
    );
    expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute("aria-sort", "none");
    expect(window.location.hash).toBe("#sort=colour");
    // The whole set, not the first page: every amber (6) before the first Blue; no value last ascending.
    expect(firstColours(7)).toEqual(["amber", "amber", "amber", "amber", "amber", "amber", "Blue"]);
    await userEvent.click(within(screen.getByRole("columnheader", { name: "Colour" })).getByRole("button", { name: "Colour" }));
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Colour" })).toHaveAttribute("aria-sort", "descending");
    });
    // No value last in both directions (SD-S2): descending starts with the highest colour.
    expect(firstColours(1)).toEqual(["teal"]);
    expect(window.location.hash).toBe("#sort=-colour");
  });

  it("becomes sortable when the Columns menu shows it", async () => {
    render(<List hidden />);
    await screen.findByText("30 items");
    expect(screen.queryByRole("columnheader", { name: "Colour" })).toBeNull();
    await userEvent.click(screen.getByText("Columns"));
    await userEvent.click(screen.getByRole("checkbox", { name: "Colour" }));
    const header = screen.getByRole("columnheader", { name: "Colour" });
    await userEvent.click(within(header).getByRole("button", { name: "Colour" }));
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Colour" })).toHaveAttribute("aria-sort", "ascending");
    });
    expect(screen.getByRole("note")).toHaveTextContent("Sorted in your browser");
  });

  it.each([
    ["a primary table", ""],
    ["an embedded table, under its prefix", "embedded."],
  ])("restores the order on reload and on Back, for %s", async (_what, prefix) => {
    window.history.replaceState(null, "", `/#${prefix}sort=-colour`);
    const first = render(<List prefix={prefix} />);
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Colour" })).toHaveAttribute("aria-sort", "descending");
    });
    expect(screen.queryByText("Link corrected.")).toBeNull();
    first.unmount();

    // Reload: a fresh mount from the same address.
    render(<List prefix={prefix} />);
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Colour" })).toHaveAttribute("aria-sort", "descending");
    });
    expect(firstColours(1)).toEqual(["teal"]);

    // A new order (the default, so the address drops it), then Back.
    await userEvent.click(within(screen.getByRole("columnheader", { name: "Name" })).getByRole("button", { name: "Name" }));
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute("aria-sort", "ascending");
    });
    expect(window.location.hash).toBe("");
    window.history.back();
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Colour" })).toHaveAttribute("aria-sort", "descending");
    });
    expect(window.location.hash).toBe(`#${prefix}sort=-colour`);
  });

  it.each([
    ["changed while it was read", () => server(true), "the list changed while it was being read", "Item 00"],
    [
      "longer than the walk reads",
      () =>
        vi.fn((_q: unknown, cursor: string | null) =>
          Promise.resolve<Page>({ items: [{ id: `x${cursor ?? "0"}`, name: "x", colour: "teal" }], total: 1e9, next_cursor: String(Number(cursor ?? 0) + 1) }),
        ),
      // walkLimit 10 × 50 pages: the bound is the real one, never a fixed 10,000.
      "this list is longer than 500 rows; the server cannot sort by this column yet",
      "x",
    ],
    [
      "without a total, longer than one page",
      () =>
        vi.fn((_q: unknown, cursor: string | null) => {
          const at = Number(cursor ?? 0);
          return Promise.resolve<Page>({ items: ITEMS.slice(at, at + 10), total: null, next_cursor: at + 10 < ITEMS.length ? String(at + 10) : null });
        }),
      "this list does not report its size (it is longer than one page); the server cannot sort by this column yet",
      "Item 00",
    ],
  ])("refuses a sort over a list %s: says why, keeps the table and its previous order, and drops the sort from the address", async (_what, make, why, first) => {
    window.history.replaceState(null, "", "/#sort=colour");
    render(<List fetch={make()} />);
    const notice = await screen.findByText("Sort not applied.", {}, { timeout: 10_000 });
    expect(notice.parentElement).toHaveTextContent(`Sorting by Colour needs the whole list read in your browser, and ${why}`);
    expect(notice.parentElement).toHaveTextContent("The previous order is kept.");
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute("aria-sort", "ascending");
    });
    expect(screen.getByRole("columnheader", { name: "Colour" })).toHaveAttribute("aria-sort", "none");
    expect(window.location.hash).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    // The rows are the API's order, never a partial browser order.
    expect(screen.getAllByRole("rowheader")[0]).toHaveTextContent(first);
  }, 20_000);

  it("keeps the order the reader had when a later browser-side sort is refused", async () => {
    window.history.replaceState(null, "", "/#sort=-name");
    render(<List fetch={server(true)} />);
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute("aria-sort", "descending");
    });
    await userEvent.click(within(screen.getByRole("columnheader", { name: "Colour" })).getByRole("button", { name: "Colour" }));
    expect(await screen.findByText("Sort not applied.")).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.hash).toBe("#sort=-name");
    });
    expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute("aria-sort", "descending");
    expect(screen.getByRole("table")).toBeInTheDocument();
  });

  it("keeps the page the reader was on, as well as the order, when a sort is refused (delta review N-2)", async () => {
    window.history.replaceState(null, "", "/#sort=-name&page=2");
    render(<List fetch={server(true)} />);
    await waitFor(() => {
      expect(screen.getAllByRole("rowheader")[0]).toHaveTextContent("Item 25");
    });
    await userEvent.click(within(screen.getByRole("columnheader", { name: "Colour" })).getByRole("button", { name: "Colour" }));
    expect(await screen.findByText("Sort not applied.")).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.hash).toBe("#sort=-name&page=2");
    });
    expect(screen.getAllByRole("rowheader")[0]).toHaveTextContent("Item 25");
    expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute("aria-sort", "descending");
  });
});

describe("a column whose field the caller may not see on any row (SD-S4)", () => {
  // The capabilities are the viewer's (passed in); the list's own API is a plain function.
  const items = server();
  function Restricted({ permissions }: { permissions: string[] }) {
    return (
      <PermissionsProvider permissions={permissions}>
        <ListView<Item, Page>
          what="items"
          noun="item"
          fetch={items}
          urlPrefix=""
          idOf={(x) => x.id}
          walkLimit={10}
          sorts={[{ value: "name", label: "Name, A–Z" }]}
          table={{
            prefsKey: "ebm.test.table.restricted.v1",
            columns: [
              { id: "name", label: "Name", mandatory: true, sortKey: "name", cell: (x) => x.name },
              { id: "colour", label: "Colour", withheldWithout: "inventory:read_restricted", sortValue: (x) => textValue(x.colour), cell: (x) => x.colour ?? "-" },
            ],
          }}
          renderLoading={() => <p>Loading items</p>}
          renderError={(e) => <p role="alert">{String(e)}</p>}
        />
      </PermissionsProvider>
    );
  }

  it("sorts for a caller who may see it", async () => {
    render(<Restricted permissions={["inventory:read", "inventory:read_restricted"]} />);
    await screen.findByText("30 items");
    expect(within(screen.getByRole("columnheader", { name: "Colour" })).getByRole("button")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Colour, ascending" })).toBeInTheDocument();
  });

  it("is neither offered nor sortable for one who may not (Demo Observer), and its header says why", async () => {
    render(<Restricted permissions={["inventory:read", "watch:manage_own"]} />);
    await screen.findByText("30 items");
    const header = screen.getByRole("columnheader", { name: "Colour" });
    expect(within(header).queryByRole("button")).toBeNull();
    expect(header).not.toHaveAttribute("aria-sort");
    expect(header).toHaveAccessibleDescription("Not sortable: withheld for your role");
    expect(screen.queryByRole("option", { name: /Colour/ })).toBeNull();
  });

  it("refuses a link that asks for it, with the reason, and never asks the API", async () => {
    window.history.replaceState(null, "", "/#sort=-colour");
    render(<Restricted permissions={["inventory:read"]} />);
    const notice = await screen.findByText("Sort not applied.");
    expect(notice.parentElement).toHaveTextContent("Sorting by Colour is not available to your role: its values are withheld for your role on every row");
    await waitFor(() => {
      expect(window.location.hash).toBe("");
    });
    expect(screen.queryByText("Link corrected.")).toBeNull();
    await screen.findByText("30 items");
  });
});

describe("a clock-dependent sort without the answer's clock", () => {
  function Clocked({ clock }: { clock: string | null }) {
    return (
      <ListView<Item, Page>
        what="items"
        noun="item"
        fetch={server()}
        urlPrefix=""
        idOf={(x) => x.id}
        walkLimit={10}
        clockOf={() => clock}
        sorts={[{ value: "name", label: "Name, A–Z" }]}
        table={{
          prefsKey: "ebm.test.table.clock.v1",
          columns: [
            { id: "name", label: "Name", mandatory: true, sortKey: "name", cell: (x) => x.name },
            { id: "left", label: "Time left", sortNeedsClock: true, sortValue: (x, c) => (c === null ? null : textValue(x.colour)), cell: (x) => x.colour ?? "-" },
          ],
        }}
        renderLoading={() => <p>Loading items</p>}
        renderError={(e) => <p role="alert">{String(e)}</p>}
      />
    );
  }

  it("is offered with a clock", async () => {
    render(<Clocked clock="2026-10-01T12:00:00Z" />);
    await screen.findByText("30 items");
    expect(within(screen.getByRole("columnheader", { name: "Time left" })).getByRole("button")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Time left, ascending" })).toBeInTheDocument();
  });

  it("is neither offered nor applied without one", async () => {
    window.history.replaceState(null, "", "/#sort=left");
    render(<Clocked clock={null} />);
    const notice = await screen.findByText("Sort not applied.");
    expect(notice.parentElement).toHaveTextContent("Sorting by Time left needs the time the server answered at, which this response did not give.");
    await waitFor(() => {
      expect(window.location.hash).toBe("");
    });
    expect(within(screen.getByRole("columnheader", { name: "Time left" })).queryByRole("button")).toBeNull();
    expect(screen.getByRole("columnheader", { name: "Time left" })).not.toHaveAttribute("aria-sort");
    expect(screen.queryByRole("option", { name: /Time left/ })).toBeNull();
  });
});

describe("paging and filtering a browser-sorted list", () => {
  type M = { id: string; colour: string | null };
  const PALETTE = ["teal", "amber", null, "Blue", "crimson", "olive", "Navy"];
  const MANY: M[] = Array.from({ length: 130 }, (_, i) => ({ id: `m${String(i).padStart(3, "0")}`, colour: PALETTE[(i * 5) % 7]! }));
  /** The API filters `kind=even` by position; pages are offsets. */
  function api() {
    const calls: string[] = [];
    const fetch = vi.fn((query: Readonly<Record<string, string | undefined>>, cursor: string | null, limit: number) => {
      calls.push(new URLSearchParams(query as Record<string, string>).toString());
      const set = query.kind === "even" ? MANY.filter((_, i) => i % 2 === 0) : MANY;
      const at = Number(cursor ?? 0);
      return Promise.resolve({ items: set.slice(at, at + limit), total: set.length, next_cursor: at + limit < set.length ? String(at + limit) : null });
    });
    return { calls, fetch };
  }
  /** Written here: nulls last in both directions (SD-S2), colours by an en-US base collator, ties by id in the direction. */
  const collator = new Intl.Collator("en-US", { sensitivity: "base" });
  function reference(items: readonly M[], descending: boolean): string[] {
    const sign = descending ? -1 : 1;
    return [...items]
      .sort((a, b) => {
        if (a.colour === null || b.colour === null) return a.colour === b.colour ? sign * a.id.localeCompare(b.id) : a.colour === null ? 1 : -1;
        return sign * (collator.compare(a.colour, b.colour) || a.id.localeCompare(b.id));
      })
      .map((x) => x.id);
  }
  function Many({ fetch }: { fetch: ReturnType<typeof api>["fetch"] }) {
    return (
      <ListView<M, { items: M[]; total: number; next_cursor: string | null }>
        what="things"
        noun="thing"
        fetch={fetch}
        urlPrefix=""
        idOf={(x) => x.id}
        walkLimit={20}
        filters={[{ id: "kind", label: "Kind", options: [{ value: "even", label: "Even", api: { kind: "even" } }] }]}
        sorts={[{ value: "id", label: "Id" }]}
        table={{
          prefsKey: "ebm.test.table.many.v1",
          columns: [
            { id: "id", label: "Id", mandatory: true, sortKey: "id", cell: (x) => x.id },
            { id: "colour", label: "Colour", sortValue: (x) => textValue(x.colour), cell: (x) => x.colour ?? "-" },
          ],
        }}
        renderLoading={() => <p>Loading things</p>}
        renderError={(e) => <p role="alert">{String(e)}</p>}
      />
    );
  }

  it.each([
    [25, false],
    [25, true],
    [50, false],
    [50, true],
  ])("reads the filtered query and pages it at %i rows (descending: %s) into the whole order, no row twice or missing", async (size, descending) => {
    const even = MANY.filter((_, i) => i % 2 === 0);
    const expected = reference(even, descending);
    const pages = Math.ceil(expected.length / size);
    expect(pages).toBeGreaterThan(1);
    const seen: string[] = [];
    for (let page = 1; page <= pages; page += 1) {
      const { calls, fetch } = api();
      const sizePart = size === 25 ? "" : `&size=${String(size)}`;
      const pagePart = page === 1 ? "" : `&page=${String(page)}`;
      window.history.replaceState(null, "", `/#kind=even&sort=${descending ? "-" : ""}colour${sizePart}${pagePart}`);
      const view = render(<Many fetch={fetch} />);
      await screen.findByText(`${String(even.length)} things · of ${String(MANY.length)}`);
      expect(screen.getByRole("note")).toHaveTextContent(`Sorted in your browser over all ${String(even.length)} things the query returned`);
      // Every read of the whole list asked the filtered query, never the unfiltered one.
      expect(calls.filter((c) => !c.includes("kind=even"))).toEqual(["sort=id"]); // the "· of M" count only
      seen.push(...screen.getAllByRole("rowheader").map((h) => h.textContent));
      view.unmount();
    }
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(even.length);
  });
});

describe("a table whose rows are one complete answer (StaticTable)", () => {
  const columns = [
    { id: "name", label: "Name", mandatory: true, sortValue: (x: Item) => textValue(x.name), cell: (x: Item) => x.name },
    { id: "colour", label: "Colour", sortValue: (x: Item) => textValue(x.colour), cell: (x: Item) => x.colour ?? "Not known" },
  ];
  const Static = ({ complete = true }: { complete?: boolean }) => (
    <StaticTable caption="Things" prefsKey="ebm.test.table.static.v1" urlPrefix="things." columns={columns} rows={ITEMS} rowKey={(x) => x.id} complete={complete} />
  );

  it("corrects a link with a sort it does not offer: says so, and shows the answer's order", async () => {
    window.history.replaceState(null, "", "/#things.sort=-nonsense");
    render(<Static />);
    expect(await screen.findByRole("status")).toHaveTextContent("Link corrected. Ignored sort: not valid for this table.");
    expect(screen.getAllByRole("rowheader").map((h) => h.textContent)).toEqual(ITEMS.map((x) => x.name));
    for (const name of ["Name", "Colour"]) expect(screen.getByRole("columnheader", { name })).toHaveAttribute("aria-sort", "none");
  });

  it("sorts from its header under its own prefix, and restores the order from the address", async () => {
    const first = render(<Static />);
    await userEvent.click(within(screen.getByRole("columnheader", { name: "Colour" })).getByRole("button", { name: "Colour" }));
    expect(screen.getByRole("columnheader", { name: "Colour" })).toHaveAttribute("aria-sort", "ascending");
    expect(window.location.hash).toBe("#things.sort=colour");
    first.unmount();
    render(<Static />);
    expect(screen.getByRole("columnheader", { name: "Colour" })).toHaveAttribute("aria-sort", "ascending");
    expect(firstColours(1)).toEqual(["amber"]);
  });

  it("offers no order when the answer may be cut at the API's bound", () => {
    window.history.replaceState(null, "", "/#things.sort=colour");
    render(<Static complete={false} />);
    expect(screen.getByRole("columnheader", { name: "Colour" })).not.toHaveAttribute("aria-sort");
    expect(within(screen.getByRole("columnheader", { name: "Colour" })).queryByRole("button")).toBeNull();
    expect(screen.getByText(/Not sortable/)).toBeInTheDocument();
    expect(firstColours(1)).toEqual(["teal"]);
  });
});

describe("a column with a server key, on live data (serverSortKeys, owner SD-S1)", () => {
  /** The API: sorts by colour (missing last both ways, ties by id) and pages with its cursor; records every read. */
  function sortingServer() {
    return vi.fn((query: Readonly<Record<string, string | undefined>>, cursor: string | null, limit: number) => {
      const sort = query.sort ?? "";
      const set = sort.replace(/^-/, "") === "colour" ? sortComplete(ITEMS, (x) => textValue(x.colour), (x) => x.id, sort.startsWith("-")) : ITEMS;
      const at = Number(cursor ?? 0);
      return Promise.resolve<Page>({ items: set.slice(at, at + limit), total: set.length, next_cursor: at + limit < set.length ? String(at + limit) : null });
    });
  }
  function Live({ fetch, server = true, restricted = false }: { fetch: ListViewProps<Item, Page>["fetch"]; server?: boolean; restricted?: boolean }) {
    return (
      <ListView<Item, Page>
        what="items"
        noun="item"
        fetch={fetch}
        urlPrefix=""
        idOf={(x) => x.id}
        walkLimit={10}
        serverSortKeys={server}
        sorts={[{ value: "name", label: "Name, A–Z" }]}
        table={{
          prefsKey: "ebm.test.table.server.v1",
          columns: [
            { id: "name", label: "Name", mandatory: true, sortKey: "name", cell: (x) => x.name },
            {
              id: "colour",
              label: "Colour",
              sortKey: "colour",
              ...(restricted ? { withheldWithout: "inventory:read_restricted" as const } : {}),
              sortValue: (x) => textValue(x.colour),
              cell: (x) => x.colour ?? "Not known",
            },
          ],
        }}
        renderLoading={() => <p>Loading items</p>}
        renderError={(e) => <p role="alert">{String(e)}</p>}
      />
    );
  }
  const reads = (fetch: ReturnType<typeof sortingServer>) => fetch.mock.calls.map(([q, c, l]) => `${q.sort ?? ""} ${c ?? "-"} ${String(l)}`);

  it("asks the API for the order, one page at a time, and never reads the whole list", async () => {
    const fetch = sortingServer();
    render(<Live fetch={fetch} />);
    await screen.findByText("30 items");
    fetch.mockClear();
    await userEvent.click(within(screen.getByRole("columnheader", { name: "Colour" })).getByRole("button", { name: "Colour" }));
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Colour" })).toHaveAttribute("aria-sort", "ascending");
    });
    expect(window.location.hash).toBe("#sort=colour");
    // One read: the API's first page of 25 in its order; no walk of 10-row pages, no browser-sort note.
    expect(reads(fetch)).toEqual(["colour - 25"]);
    expect(screen.queryByText(/Sorted in your browser/)).toBeNull();
    expect(firstColours(1)).toEqual(["amber"]);
    await userEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => {
      expect(screen.getAllByRole("rowheader")).toHaveLength(5);
    });
    // Page 2 is the API's cursor: the missing colours last, by id.
    expect(reads(fetch).at(-1)).toBe("colour 25 25");
    expect(firstColours(5).slice(-1)).toEqual(["Not known"]);
    expect(screen.getByRole("option", { name: "Colour, descending" })).toBeInTheDocument();
  });

  it("is sorted in the browser over the complete list where the column has no server key (a static demo)", async () => {
    const fetch = sortingServer();
    render(<Live fetch={fetch} server={false} />);
    await screen.findByText("30 items");
    await userEvent.click(within(screen.getByRole("columnheader", { name: "Colour" })).getByRole("button", { name: "Colour" }));
    expect(await screen.findByText(/Sorted in your browser over all 30 items/)).toBeInTheDocument();
    expect(reads(fetch).filter((r) => r.startsWith("colour"))).toEqual([]);
  });

  it("refuses a link to a server key the role may not use, keeping the previous page, and never asks the API (SD-S4)", async () => {
    window.history.replaceState(null, "", "/#sort=-colour&page=2");
    const fetch = sortingServer();
    render(
      <PermissionsProvider permissions={["inventory:read"]}>
        <Live fetch={fetch} restricted />
      </PermissionsProvider>,
    );
    const notice = await screen.findByText("Sort not applied.");
    expect(notice.parentElement).toHaveTextContent("Sorting by Colour is not available to your role");
    await waitFor(() => {
      expect(window.location.hash).toBe("#page=2");
    });
    await waitFor(() => {
      expect(screen.getAllByRole("rowheader")[0]).toHaveTextContent("Item 25");
    });
    expect(within(screen.getByRole("columnheader", { name: "Colour" })).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("option", { name: /Colour/ })).toBeNull();
    expect(reads(fetch).filter((r) => r.includes("colour"))).toEqual([]);
  });
});
