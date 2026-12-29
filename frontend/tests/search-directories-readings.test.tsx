// @vitest-environment jsdom
/**
 * R-A RA-1: the global search Directories card by the server's reading of the term. /search prefix-searches directories
 * for every path reading (unc_path, server, share), and /directories reads the same term the same way with the same
 * count, so those keep "View all directories" and the plain empty sentence. Any other reading (a SID, a name) gets the
 * "path only" sentence, which must not call the term a name, and the path-search link; no next action points at a
 * "View all" link that is absent.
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

const SHARE = "\\\\fs01\\finance";
const SID = "S-1-5-21-1-2-3-1100";
const DIRECTORY = { resource_key: "\\\\fs01\\finance", path: "\\\\FS01\\Finance", server_key: "fs01", share_key: "fs01|finance", is_acl_boundary: true } as never;

const reading = (term: string, interpreted_as: SearchResults["interpreted_as"], directories: SearchResults["directories"]): SearchResults => ({
  query: term,
  interpreted_as,
  interpretation: "Read as given.",
  limit_per_category: 10,
  // one identity, so the page shows its categories instead of "No matches to show"
  identities: [{ principal_key: SID, sid: SID, kind: "user", display_name: "Fin Ops", sam_account_name: "finops", user_principal_name: null, host_key: null, enabled: true, is_deleted: false }],
  servers: [],
  shares: [],
  directories,
  truncated: [],
  match_counts: {
    identities: { match_count: 1, match_count_kind: "exact" },
    servers: { match_count: 0, match_count_kind: "exact" },
    shares: { match_count: 0, match_count_kind: "exact" },
    directories: { match_count: directories.length, match_count_kind: "exact" },
  },
  not_searched: [],
});

async function show(term: string, data: SearchResults) {
  vi.mocked(adg.search).mockResolvedValue({ ok: true, data } as never);
  vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: false, failure: { kind: "network" } } as never);
  render(await SearchPage({ searchParams: Promise.resolve({ q: term }) }));
}

const section = () => screen.getByRole("heading", { name: /Directories/ }).closest("section") as HTMLElement;

beforeEach(() => {
  vi.mocked(currentViewer).mockResolvedValue({ status: "signed-in", session: { accessToken: "t", expiresAt: "2099-01-01T00:00:00Z", mode: "development" } } as never);
});

describe("RA-1: the Directories card for a \\\\server\\share term", () => {
  it("says nothing about a name when the share path was searched by prefix and found none", async () => {
    await show(SHARE, reading(SHARE, "share", []));
    expect(within(section()).getByText("Nothing in this category matched.")).toBeInTheDocument();
    expect(within(section()).queryByText(/by path only/)).toBeNull();
    expect(within(section()).queryByText(/a name/)).toBeNull();
  });

  it("offers View all directories and points the table's next action at it (the counts are equal for this shape)", async () => {
    await show(SHARE, reading(SHARE, "share", [DIRECTORY]));
    expect(within(section()).getByRole("link", { name: "View all directories" })).toHaveAttribute("href", `/resources/directories#q=${encodeURIComponent(SHARE)}`);
    expect(within(section()).queryByRole("link", { name: /^Search directory paths/ })).toBeNull();
    expect(section().querySelector("[data-next-action]")).toHaveTextContent("use the View all link below");
  });
});

describe("RA-1: the Directories card for a SID term", () => {
  it("does not call the term a name, and links a path search", async () => {
    await show(SID, reading(SID, "sid", []));
    expect(within(section()).getByText("Global search matches directories by path only, so this term finds none here. The directories list also finds it inside a path.")).toBeInTheDocument();
    expect(within(section()).queryByText(/a name/)).toBeNull();
    expect(within(section()).queryByRole("link", { name: "View all directories" })).toBeNull();
    expect(within(section()).getByRole("link", { name: `Search directory paths for \u201c${SID}\u201d` })).toHaveAttribute("href", `/resources/directories#q=${SID}`);
  });

  it("offers no next action that points at an absent View all link", async () => {
    await show(SID, reading(SID, "sid", [DIRECTORY]));
    expect(within(section()).queryByRole("link", { name: /^View all/ })).toBeNull();
    expect(section().querySelector("[data-next-action]")).toBeNull();
  });
});
