// @vitest-environment jsdom
/**
 * The global search page (D-ADG-9): each searched category states how many match (exact, or at least), shows the top
 * of an order the server chose, and opens the matching list with the term; a category that was not searched is said to
 * be so and never counted; the four tables have their own ids.
 */
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
// The shared table keeps its id in its preferences key, not in the markup: the stand-in shows it.
vi.mock("@/components/SortableTable", () => ({
  SortableTable: ({ id, rows, nextAction }: { id: string; rows: { key: string }[]; nextAction?: React.ReactNode }) => (
    <>
      <table data-table-id={id}>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              <td>{row.key}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {nextAction ? <p data-next-action>{nextAction}</p> : null}
    </>
  ),
}));
vi.mock("@/lib/api/adg", () => ({ search: vi.fn(), fetchCollectionStatus: vi.fn() }));

import SearchPage from "@/app/search/page";
import * as adg from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import type { SearchResults } from "@/lib/contracts";

const results = (over: Partial<SearchResults> = {}): SearchResults => ({
  query: "fin",
  interpreted_as: "name",
  interpretation: "Read as a name.",
  limit_per_category: 10,
  identities: [{ principal_key: "S-1-5-21-1-2-3-1100", sid: "S-1-5-21-1-2-3-1100", kind: "user", display_name: "Fin Ops", sam_account_name: "finops", user_principal_name: null, host_key: null, enabled: true, is_deleted: false }],
  servers: [{ server_key: "fin01", name: "FIN01", dns_host_name: null }],
  shares: [
    { share_key: "fin01|a", server_key: "fin01", name: "A", unc_path: "\\\\FIN01\\A", share_type: "disk", description: null },
    { share_key: "fin02|b", server_key: "fin02", name: "B", unc_path: "\\\\FIN02\\B", share_type: "disk", description: null },
  ],
  directories: [],
  truncated: ["servers"],
  match_counts: {
    identities: { match_count: 1, match_count_kind: "exact" },
    servers: { match_count: 124, match_count_kind: "exact" },
    shares: { match_count: 10_000, match_count_kind: "lower_bound" },
    directories: { match_count: 0, match_count_kind: "exact" },
  },
  not_searched: [],
  ...over,
});

async function show(data: SearchResults, params: { q?: string; sort?: string } = { q: "fin" }) {
  vi.mocked(adg.search).mockResolvedValue({ ok: true, data } as never);
  vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: true, data: { health: "healthy", summary: "Current.", concerns: [], collectors: [] } } as never);
  render(await SearchPage({ searchParams: Promise.resolve(params) }));
}

beforeEach(() => {
  vi.mocked(currentViewer).mockResolvedValue({ status: "signed-in", session: { accessToken: "t", expiresAt: "2099-01-01T00:00:00Z", mode: "development" } } as never);
});

describe("the search page", () => {
  it("states each category's count, exact or at least, and that only the top is shown", async () => {
    await show(results());
    expect(screen.getByRole("heading", { name: /Servers\s*· 124 matches/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Shares\s*· at least 10,000 matches/ })).toBeInTheDocument();
    expect(screen.getByText(/Showing the first 1 of 124 matches, in the order chosen above/)).toBeInTheDocument();
  });

  it("asks the server for the chosen order and offers no order of its own", async () => {
    await show(results(), { q: "fin", sort: "identifier" });
    expect(adg.search).toHaveBeenCalledWith("t", "fin", "identifier");
    const order = screen.getByRole("navigation", { name: "Order the top results" });
    expect(within(order).getByRole("link", { name: "Name" })).toHaveAttribute("href", "/search?q=fin");
    expect(within(order).getByRole("link", { name: "Detail" })).toHaveAttribute("href", "/search?q=fin&sort=detail");
    // No column of a category table sorts the rows in hand.
    expect(screen.queryByRole("button", { name: /^Name$/ })).not.toBeInTheDocument();
  });

  it("opens the matching list with the term", async () => {
    await show(results({ truncated: [] }));
    const hrefs = screen.getAllByRole("link", { name: /^(View all|Search directory paths)/ }).map((a) => [a.textContent, a.getAttribute("href")]);
    expect(hrefs).toEqual([
      ["View all users", "/identities/users#q=fin"],
      ["View all groups", "/identities/groups#q=fin"],
      ["View all servers", "/resources#q=fin"],
      ["View all shares", "/resources/shares#q=fin"],
      ["Search directory paths for \u201cfin\u201d", "/resources/directories#q=fin"],
    ]);
  });

  it.each(["unc_path", "server"] as const)("keeps View all directories and the plain empty sentence when the server read the term as %s (F10)", async (kind) => {
    await show(results({ interpreted_as: kind }));
    const section = screen.getByRole("heading", { name: /Directories/ }).closest("section") as HTMLElement;
    expect(within(section).getByRole("link", { name: "View all directories" })).toHaveAttribute("href", "/resources/directories#q=fin");
    expect(within(section).getByText("Nothing in this category matched.")).toBeInTheDocument();
    expect(within(section).queryByText(/by path only/)).toBeNull();
  });

  it("says global search matches directories by path only, and links a path search, for a name term (F10)", async () => {
    await show(results({ query: "fin ops", interpreted_as: "name" }), { q: "fin ops" });
    const section = screen.getByRole("heading", { name: /Directories/ }).closest("section") as HTMLElement;
    expect(within(section).getByText(/Global search matches directories by path only/)).toBeInTheDocument();
    expect(within(section).queryByText("Nothing in this category matched.")).toBeNull();
    expect(within(section).queryByRole("link", { name: "View all directories" })).toBeNull();
    expect(within(section).getByRole("link", { name: "Search directory paths for \u201cfin ops\u201d" })).toHaveAttribute("href", "/resources/directories#q=fin%20ops");
  });

  it("leaves a not-searched Directories card unchanged (F10)", async () => {
    await show(results({ not_searched: [{ category: "directories", reason: "Not searched: needs resources:read." }] }));
    const section = screen.getByRole("heading", { name: /Directories/ }).closest("section") as HTMLElement;
    expect(within(section).getByText("Not searched.")).toBeInTheDocument();
    expect(within(section).queryByRole("link")).toBeNull();
    expect(within(section).queryByText(/by path only/)).toBeNull();
  });

  it("offers one View all shares, for every server, and no per-server share links (A-R4)", async () => {
    await show(results());
    expect(screen.getAllByRole("link", { name: /^View all shares/ })).toHaveLength(1);
    expect(screen.queryByText(/There is no list of every share across servers/)).not.toBeInTheDocument();
  });

  it("says, under a first-rows table that offers no sort, where the complete list sorts (A-7)", async () => {
    await show(results());
    const section = screen.getByRole("heading", { name: /^Shares/ }).closest("section") as HTMLElement;
    // The table is a stand-in here; the notice it ends (and the unchanged text without a next action) is tested in next-actions.test.tsx.
    expect(section.querySelector("[data-next-action]")).toHaveTextContent("To order every match, use the View all link below.");
  });

  it("says a category was not searched, and never counts it", async () => {
    await show(results({ identities: [], match_counts: { servers: { match_count: 1, match_count_kind: "exact" } }, not_searched: [{ category: "identities", reason: "Your account may not search identities." }] }));
    const section = screen.getByRole("heading", { name: "Identities" }).closest("section") as HTMLElement;
    expect(within(section).getByText("Not searched.")).toBeInTheDocument();
    expect(section.textContent).not.toMatch(/matches/);
    expect(within(section).queryByRole("table")).not.toBeInTheDocument();
  });

  it("words an unauthorized category once, with the next action, and says nothing about the objects", async () => {
    await show(results({ identities: [], match_counts: {}, not_searched: [{ category: "identities", reason: "Not searched: this account lacks the 'identities:read' capability." }] }));
    const section = screen.getByRole("heading", { name: "Identities" }).closest("section") as HTMLElement;
    expect(section).toHaveTextContent("Not searched. This account lacks the 'identities:read' capability. Ask an administrator for that capability.");
    expect(section.textContent).not.toMatch(/Not searched\. Not searched/);
    expect(screen.getByRole("alert")).toHaveTextContent("identities: This account lacks the 'identities:read' capability.");
  });

  it("keeps the term and the results when the server refuses the sort, and says so", async () => {
    vi.mocked(adg.search).mockReset();
    vi.mocked(adg.search).mockImplementation(((_t: string, _q: string, sort?: string) =>
      Promise.resolve(
        sort === undefined
          ? { ok: true, data: results() }
          : { ok: false, failure: { kind: "invalid_request", status: 422, code: "invalid_sort", message: "refused" } },
      )) as never);
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: true, data: { health: "healthy", summary: "Current.", concerns: [], collectors: [] } } as never);
    render(await SearchPage({ searchParams: Promise.resolve({ q: "fin", sort: "detail" }) }));
    expect(adg.search).toHaveBeenNthCalledWith(1, "t", "fin", "detail");
    expect(adg.search).toHaveBeenNthCalledWith(2, "t", "fin");
    expect(screen.getByText("Sort not applied.")).toBeInTheDocument();
    expect(screen.getByText(/The results are in name order; your search term is kept/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Servers\s*· 124 matches/ })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: /Search identities/ })).toHaveValue("fin");
  });

  it("says a sort the page does not offer was ignored, and shows the name order", async () => {
    await show(results(), { q: "fin", sort: "nonsense" });
    expect(adg.search).toHaveBeenLastCalledWith("t", "fin", undefined);
    expect(screen.getByText("Sort not applied.")).toBeInTheDocument();
    expect(screen.getByText(/not one global search offers/)).toBeInTheDocument();
  });

  it("gives each category table its own id", async () => {
    await show(results({ directories: [{ resource_key: "r1", path: "\\\\FIN01\\A\\x", server_key: "fin01", share_key: "fin01|a", is_acl_boundary: true }] }));
    const ids = Array.from(document.querySelectorAll("table")).map((t) => t.getAttribute("data-table-id"));
    expect(ids).toEqual(["search-identities", "search-servers", "search-shares", "search-directories"]);
  });
});
