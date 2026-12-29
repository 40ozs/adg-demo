// PORT: copied from CSW frontend/src/components/table/ListView.test.tsx @ 0663c96 (sha256 a4ab6220d02d13c698fe44544b64e826c3d206efdce5f77def10aa02cd0f94c7).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
// @vitest-environment jsdom
/**
 * The shared list (components/table): whole-set semantics, URL-fragment state, paging, and column preferences. Generic:
 * a fake API answers here, not CSW's.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ListView, type ListViewProps, UndecidableFilterError } from "@/components/table/ListView";

type Item = { id: string; name: string; due: string | null };
type Page = { items: Item[]; total: number | null; next_cursor: string | null };
const ITEMS: Item[] = Array.from({ length: 60 }, (_, i) => ({
  id: `i${String(i)}`,
  name: `Item ${String(i)}`,
  due: i % 2 ? "soon" : null,
}));

/** A server over ITEMS: `kind` filters on the server, cursors are offsets, `sort=-name` reverses. */
function server() {
  const calls: string[] = [];
  const fetch = vi.fn((query: Readonly<Record<string, string | undefined>>, cursor: string | null, limit: number) => {
    calls.push(
      new URLSearchParams({
        ...(query as Record<string, string>),
        limit: String(limit),
        ...(cursor ? { cursor } : {}),
      }).toString(),
    );
    if (query.q === "secret") return Promise.reject(new Error("refused"));
    let items = query.kind === "odd" ? ITEMS.filter((_, i) => i % 2) : ITEMS;
    if (query.sort === "-name") items = [...items].reverse();
    const at = Number(cursor ?? 0);
    const next = at + limit < items.length ? String(at + limit) : null;
    return Promise.resolve<Page>({ items: items.slice(at, at + limit), total: items.length, next_cursor: next });
  });
  return { calls, fetch };
}

function renderList(props: Partial<ListViewProps<Item, Page>> = {}) {
  const api = server();
  render(
    <ListView<Item, Page>
      what="items"
      noun="item"
      fetch={api.fetch}
      urlPrefix=""
      idOf={(x) => x.id}
      sorts={[
        { value: "name", label: "Name, A–Z" },
        { value: "-name", label: "Name, Z–A" },
      ]}
      filters={[
        { id: "kind", label: "Kind", options: [{ value: "odd", label: "Odd", api: { kind: "odd" } }] },
        { id: "due", label: "Due", options: [{ value: "soon", label: "Due soon", local: (x) => x.due === "soon" }] },
      ]}
      table={{
        prefsKey: "ebm.test.table.items.v1",
        columns: [
          { id: "name", label: "Name", mandatory: true, sortKey: "name", cell: (x) => x.name },
          { id: "due", label: "Due", cell: (x) => x.due ?? "-" },
        ],
      }}
      renderLoading={() => <p>Loading items</p>}
      renderError={(e) => <p role="alert">{e instanceof UndecidableFilterError ? "undecidable" : String(e)}</p>}
      isRefusedSearch={(e) => e instanceof Error && e.message === "refused"}
      {...props}
    />,
  );
  return api;
}

describe("ListView", () => {
  it("pages through the server with 25/50/100 rows, keeping the state in the address", async () => {
    const { calls } = renderList();
    expect(await screen.findByText("Rows 1–25 of 60")).toBeInTheDocument();
    expect(screen.getByText("60 items")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(await screen.findByText("Rows 26–50 of 60")).toBeInTheDocument();
    expect(screen.getByText("Page 2 of 3")).toBeInTheDocument();
    expect(window.location.hash).toBe("#page=2");
    expect(calls.at(-1)).toBe("sort=name&limit=25&cursor=25");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Rows per page" }), "50");
    expect(await screen.findByText("Rows 1–50 of 60")).toBeInTheDocument();
    expect(window.location.hash).toBe("#size=50");
  });

  it("opens a deep link to page 3 by reading the pages before it", async () => {
    window.history.replaceState(null, "", "/#page=3&sort=-name");
    const { calls } = renderList();
    expect(await screen.findByText("Rows 51–60 of 60")).toBeInTheDocument();
    expect(screen.getByRole("rowheader", { name: "Item 0" })).toBeInTheDocument();
    expect(calls).toEqual(
      expect.arrayContaining(["sort=-name&limit=25", "sort=-name&limit=25&cursor=25", "sort=-name&limit=25&cursor=50"]),
    );
  });

  it("corrects an invalid link, says what it ignored, and shows the nearest valid view", async () => {
    window.history.replaceState(null, "", "/#sort=due&size=7&kind=even&q=ok");
    renderList();
    const notice = await screen.findByText("Link corrected.");
    expect(notice.parentElement).toHaveTextContent("Ignored sort, rows per page, kind");
    await waitFor(() => {
      expect(window.location.hash).toBe("#q=ok");
    });
  });

  it("filters on the server and reports the share of the whole list, with removable chips", async () => {
    renderList();
    await screen.findByText("60 items");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Kind" }), "odd");
    expect(await screen.findByText("30 items · of 60")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove filter Kind" }));
    expect(await screen.findByText("60 items")).toBeInTheDocument();
  });

  it("decides a filter the API lacks over the complete list, read 200 at a time and proven complete", async () => {
    const { calls } = renderList();
    await screen.findByText("60 items");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Due" }), "soon");
    expect(await screen.findByText("30 items · of 60")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent(
      "Filtered in your browser over all 60 items the query returned, read in full (1 of 1 pages",
    );
    expect(calls).toContain("sort=name&limit=200");
    expect(screen.getByRole("rowheader", { name: "Item 1" })).toBeInTheDocument();
    expect(screen.queryByRole("rowheader", { name: "Item 0" })).not.toBeInTheDocument();
  });

  it("shows no answer when a filter cannot be decided for some item", async () => {
    renderList({
      filters: [{ id: "due", label: "Due", options: [{ value: "soon", label: "Due soon", local: () => null }] }],
    });
    await screen.findByText("60 items");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Due" }), "soon");
    expect(await screen.findByRole("alert")).toHaveTextContent("undecidable");
    expect(screen.queryByText(/items/)).not.toBeInTheDocument();
  });

  it("sorts from a column header and says the order with aria-sort", async () => {
    const { calls } = renderList();
    await screen.findByText("60 items");
    const header = screen.getByRole("columnheader", { name: "Name" });
    expect(header).toHaveAttribute("aria-sort", "ascending");
    await userEvent.click(within(header).getByRole("button", { name: "Name" }));
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute("aria-sort", "descending");
    });
    expect(calls.at(-1)).toBe("sort=-name&limit=25");
    expect(window.location.hash).toBe("#sort=-name");
  });

  it("removes a search the server refused from the address", async () => {
    renderList();
    await screen.findByText("60 items");
    await userEvent.type(screen.getByRole("searchbox", { name: "Search" }), "secret{Enter}");
    expect(await screen.findByText("Search removed.")).toBeInTheDocument();
    expect(window.location.hash).toBe("");
  });

  it("hides, reorders, resizes and restores columns, and remembers them in this browser", async () => {
    renderList();
    await screen.findByText("60 items");
    const menu = screen.getByText("Columns").closest("details")!;
    await userEvent.click(screen.getByText("Columns"));
    expect(menu.open).toBe(true);
    expect(screen.getByRole("checkbox", { name: /Name/ })).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: "Due" }));
    expect(screen.queryByRole("columnheader", { name: "Due" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Due" }));
    await userEvent.click(screen.getByRole("button", { name: "Move Due up" }));
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Due", "Name"]);
    // eslint-disable-next-line no-restricted-properties -- the test reads the stored column choice
    expect(JSON.parse(window.localStorage.getItem("ebm.test.table.items.v1")!)).toMatchObject({
      order: ["due", "name"],
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Move Due down" })).toHaveFocus();
    });
    await userEvent.keyboard("{Escape}");
    expect(menu.open).toBe(false);
    expect(screen.getByText("Columns")).toHaveFocus();

    const handle = screen.getByRole("separator", { name: "Resize Name column" });
    handle.focus();
    await userEvent.keyboard("{ArrowRight}");
    await waitFor(() => {
      expect(handle).toHaveAttribute("aria-valuenow", "88");
    });
    expect(screen.getByRole("columnheader", { name: "Name" }).style.width).toBe("88px");
    await userEvent.keyboard("{Home}");
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Name" }).style.width).toBe("");
    });

    await userEvent.click(screen.getByText("Columns"));
    await userEvent.click(screen.getByRole("button", { name: "Restore default columns" }));
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Name", "Due"]);
  });
});
