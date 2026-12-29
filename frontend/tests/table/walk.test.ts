// PORT: copied from CSW frontend/src/lib/table/walk.test.ts @ 0663c96 (sha256 d1100b26466124df8f13f41be4488ce3459a03c2107b8f46db32585a6b60f8a8).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
import { describe, expect, it } from "vitest";

import { IncompleteListError, type PageLike, walkComplete } from "@/lib/table/walk";

type Item = { id: string };
const pages = (...ps: PageLike<Item>[]) => {
  const byCursor = new Map(ps.map((p, i) => [i === 0 ? null : `p${String(i + 1)}`, p]));
  return (cursor: string | null) => Promise.resolve(byCursor.get(cursor)!);
};
const ids = (...xs: string[]) => xs.map((id) => ({ id }));
const idOf = (x: Item) => x.id;

describe("walkComplete", () => {
  it("reads every page and proves the list complete", async () => {
    const list = await walkComplete(
      pages({ items: ids("a", "b"), total: 3, next_cursor: "p2" }, { items: ids("c"), total: 3, next_cursor: null }),
      idOf,
    );
    expect(list.items.map(idOf)).toEqual(["a", "b", "c"]);
    expect([list.total, list.pages]).toEqual([3, 2]);
  });

  it.each([
    [
      "a total that changes",
      [
        { items: ids("a"), total: 2, next_cursor: "p2" },
        { items: ids("b"), total: 3, next_cursor: null },
      ],
    ],
    [
      "a repeated item",
      [
        { items: ids("a"), total: 2, next_cursor: "p2" },
        { items: ids("a"), total: 2, next_cursor: null },
      ],
    ],
    ["fewer items than the total", [{ items: ids("a"), total: 2, next_cursor: null }]],
    ["no total", [{ items: ids("a"), total: null, next_cursor: null }]],
    ["an empty cursor", [{ items: ids("a"), total: 2, next_cursor: "" }]],
    [
      "more items than the total",
      [
        { items: ids("a", "b"), total: 1, next_cursor: "p2" },
        { items: [], total: 1, next_cursor: null },
      ],
    ],
  ] as const)("refuses %s", async (_name, ps) => {
    await expect(walkComplete(pages(...ps), idOf)).rejects.toBeInstanceOf(IncompleteListError);
  });

  it("says a list without a total is not sized, never that it changed", async () => {
    await expect(walkComplete(pages({ items: ids("a"), total: null, next_cursor: "p2" }), idOf)).rejects.toMatchObject({ reason: "no_total" });
  });

  it("refuses a list longer than it may read", async () => {
    const endless = (cursor: string | null) =>
      Promise.resolve({ items: [{ id: cursor ?? "start" }], total: 1000, next_cursor: `${cursor ?? ""}x` });
    await expect(walkComplete(endless, idOf, 3)).rejects.toMatchObject({ reason: "too_long" });
  });
});
