// @vitest-environment jsdom
/**
 * R-A RA-2: a refused sort keeps a NON-default previous order (the lane's test only starts from the default order).
 * Directories, on page 2 of `-path` under a filter and a search; sorting by Entries is refused; the rows, the
 * address (sort=-path, filter, search, page) and the order stay.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DirectoriesList } from "@/components/lists/ResourceLists";
import { resourceSummary } from "./factories";
import { envelope, mockApi, pageOf } from "./list-support";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const PAGE_ONE = ["zulu", "yankee"];
const PAGE_TWO = ["xray", "whiskey"];
const shown = () => screen.getAllByRole("row").slice(1).map((row) => row.textContent ?? "");
const names = (rows: string[]) => rows.map((t) => [...PAGE_ONE, ...PAGE_TWO].find((n) => t.toLowerCase().includes(n)));
const header = (name: RegExp) => within(screen.getByRole("columnheader", { name })).getByRole("button");

beforeEach(() => window.history.replaceState(null, "", "/x"));

describe("R-A: refused sort from a non-default order (Directories)", () => {
  it("keeps sort=-path, its rows, the filter, the search and the page", async () => {
    window.history.replaceState(null, "", "/x#acl_boundary=true&q=fin&sort=-path");
    const api = mockApi((call) => {
      if (call.path !== "/api/v1/directories") return {};
      const sort = call.params.get("sort");
      // the list also reads the unfiltered default once for its "of all N" wording
      if (sort === "path" && !call.params.get("q")) return pageOf([], { total: 999 });
      if (sort !== "-path") return envelope("sort_not_available", 422, [{ field: "sort", issue: "not_offered" }]);
      const second = call.params.get("cursor") === "c2";
      return pageOf((second ? PAGE_TWO : PAGE_ONE).map((n) => resourceSummary({ key: n, path: `\\\\FS01\\${n}` })), { next_cursor: second ? null : "c2", total: 60 });
    });
    const user = userEvent.setup();
    render(<DirectoriesList />);
    await screen.findAllByRole("row");
    expect(names(shown())).toEqual(PAGE_ONE);
    expect(api.calls.filter((c) => c.path === "/api/v1/directories").at(-1)?.params.get("sort")).toBe("-path");
    await user.click(await screen.findByRole("button", { name: "Next page" }));
    await waitFor(() => expect(names(shown())).toEqual(PAGE_TWO));
    const before = api.calls.length;

    await user.click(header(/^Entries/));
    await screen.findByText("Sort not applied.");

    const refused = api.calls.slice(before).find((c) => c.path === "/api/v1/directories" && !["-path", "path"].includes(c.params.get("sort") ?? ""));
    expect(refused?.params.get("sort")).toBe("-declared_ace_count");
    expect(refused?.params.get("acl_boundary")).toBe("true");
    expect(refused?.params.get("q")).toBe("fin");
    expect(names(shown())).toEqual(PAGE_TWO);
    for (const part of ["acl_boundary=true", "q=fin", "sort=-path", "page=2"]) expect(window.location.hash).toContain(part);
    expect(screen.queryByText(/could not be read/)).toBeNull();

    // and the kept order still pages: Previous page returns page 1 of -path
    await user.click(screen.getByRole("button", { name: "Previous page" }));
    await waitFor(() => expect(names(shown())).toEqual(PAGE_ONE));
    const last = api.calls.filter((c) => c.path === "/api/v1/directories").at(-1);
    expect(last?.params.get("sort")).toBe("-path");
  });
});
