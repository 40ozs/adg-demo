// @vitest-environment jsdom
/**
 * A-4: the Directories list at /resources/directories, against the A-R1 contract (fixtures: the API is built by lane B5).
 * Same list machinery as Servers and Shares: server sort on every data-bearing column, exact or lower-bound totals,
 * paging, column preferences, fragment state, the `q` rule, the server's interpretation sentence as given.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DIRECTORY_COLUMNS, DirectoriesList } from "@/components/lists/ResourceLists";
import { accessHref } from "@/lib/access-view";
import { trailFor } from "@/lib/breadcrumbs";
import { directoryHref } from "@/lib/resources";
import { resourceSummary } from "./factories";
import { envelope, mockApi, pageOf } from "./list-support";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const row = (path: string, over = {}) => resourceSummary({ key: path.toLowerCase(), path, ...over });
const body = (rows = [row("\\\\FS01\\Finance"), row("\\\\FS01\\HR")], page = {}, extra = {}) => ({ ...pageOf(rows, page), ...extra });
const header = (name: RegExp) => within(screen.getByRole("columnheader", { name })).getByRole("button");
const paths = () => screen.getAllByRole("row").slice(1).map((r) => within(r).getByRole("rowheader").textContent);

beforeEach(() => {
  window.history.replaceState(null, "", "/resources/directories");
  localStorage.clear();
  sessionStorage.clear();
});

describe("the Directories list", () => {
  it("reads /api/v1/directories in the default order, path ascending", async () => {
    const api = mockApi(() => body());
    render(<DirectoriesList />);
    await screen.findByText("\\\\FS01\\HR");
    expect(api.calls[0]?.path).toBe("/api/v1/directories");
    expect(api.calls[0]?.params.get("sort")).toBe("path");
    expect(paths()).toEqual(["\\\\FS01\\Finance", "\\\\FS01\\HR"]);
  });

  it("offers a server sort on every data-bearing field of the row view, and sorts nothing itself", async () => {
    const ids = DIRECTORY_COLUMNS.map((c) => c.id);
    // Every field of the row view is a column (the only control column is the access link).
    for (const field of Object.keys(resourceSummary())) expect(ids, field).toContain(field);
    expect(DIRECTORY_COLUMNS.filter((c) => c.sortKey === undefined).map((c) => c.id)).toEqual(["investigate"]);
    for (const c of DIRECTORY_COLUMNS) if (c.sortKey !== undefined) expect(c.sortKey).toBe(c.id);

    const api = mockApi((call) => body(call.params.get("sort") === "-declared_ace_count" ? [row("\\\\FS01\\Zed"), row("\\\\FS01\\Alpha")] : [row("\\\\FS01\\Alpha"), row("\\\\FS01\\Zed")]));
    render(<DirectoriesList />);
    await screen.findByText("\\\\FS01\\Zed");
    await userEvent.setup().click(header(/^Entries/));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("sort")).toBe("-declared_ace_count"));
    expect(await screen.findByText("\\\\FS01\\Zed")).toBeInTheDocument();
    expect(paths()).toEqual(["\\\\FS01\\Zed", "\\\\FS01\\Alpha"]);
    expect(window.location.hash).toContain("sort=-declared_ace_count");
  });

  it("links each row to its directory and to an access investigation of it", async () => {
    mockApi(() => body([row("\\\\FS01\\Finance")]));
    render(<DirectoriesList />);
    const link = await screen.findByRole("link", { name: "\\\\FS01\\Finance" });
    expect(link).toHaveAttribute("href", directoryHref("\\\\fs01\\finance"));
    const investigate = screen.getByRole("link", { name: "Investigate access" });
    expect(investigate).toHaveAttribute("href", accessHref({ principal: "", resource: "\\\\fs01\\finance", host: "", accessPath: "remote_smb" }, "investigation"));
    const query = new URL(investigate.getAttribute("href") as string, "http://x").searchParams;
    expect([query.get("resource"), query.get("view")]).toEqual(["\\\\fs01\\finance", "investigation"]);
  });

  it("filters by ACL boundary and kind as removable chips, and by server and share keys", async () => {
    const api = mockApi(() => body());
    const user = userEvent.setup();
    render(<DirectoriesList />);
    await screen.findByText("\\\\FS01\\HR");

    await user.selectOptions(screen.getByRole("combobox", { name: "ACL boundary" }), "true");
    await waitFor(() => expect(api.calls.at(-1)?.params.get("acl_boundary")).toBe("true"));
    await user.selectOptions(screen.getByRole("combobox", { name: "Kind" }), "file");
    await waitFor(() => expect(api.calls.at(-1)?.params.get("resource_kind")).toBe("file"));
    await user.type(screen.getByRole("textbox", { name: "Server" }), "fs01");
    await user.type(screen.getByRole("textbox", { name: "Share" }), "fs01|finance");
    await user.click(screen.getByRole("button", { name: "Narrow" }));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("server")).toBe("fs01"));

    const last = api.calls.at(-1)?.params;
    expect([last?.get("acl_boundary"), last?.get("resource_kind"), last?.get("server"), last?.get("share")]).toEqual(["true", "file", "fs01", "fs01|finance"]);
    expect(window.location.hash).toContain("acl_boundary=true");
    expect(screen.getByText(/Narrowed to server:/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Remove narrowing Server" }));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("server")).toBeNull());
    expect(api.calls.at(-1)?.params.get("share")).toBe("fs01|finance");
  });

  it("restores q, filters, sort and page from the address (Back, reload)", async () => {
    window.history.replaceState(null, "", "/resources/directories#q=fin&acl_boundary=false&sort=-server_key&narrow.server=fs01");
    const api = mockApi(() => body());
    render(<DirectoriesList />);
    await screen.findByText("\\\\FS01\\HR");
    // A restored address first asks for the default view (the ported ListView); the restored view follows.
    await waitFor(() => expect(api.calls.at(-1)?.params.get("q")).toBe("fin"));
    const last = api.calls.at(-1)?.params;
    expect([last?.get("acl_boundary"), last?.get("sort"), last?.get("server")]).toEqual(["false", "-server_key", "fs01"]);
  });

  it("applies the q rule: one character is not sent and the list says why; two are sent", async () => {
    const api = mockApi(() => body());
    const user = userEvent.setup();
    render(<DirectoriesList />);
    await screen.findByText("\\\\FS01\\HR");
    const box = screen.getByRole("searchbox");
    await user.type(box, "f");
    expect(await screen.findByText("Search needs at least 2 characters")).toBeInTheDocument();
    expect(api.calls.every((c) => c.params.get("q") === null)).toBe(true);
    await user.type(box, "i");
    await waitFor(() => expect(api.calls.at(-1)?.params.get("q")).toBe("fi"));
  });

  it("prints the server's interpretation sentence as given, and the exact total or 'At least N'", async () => {
    mockApi(() => body(undefined, { total: 2 }, { interpreted_as: "unc_path", interpretation: "Read as a UNC path: directories whose path starts with \\\\FS01\\Finance." }));
    const { unmount } = render(<DirectoriesList />);
    expect(await screen.findByText("Read as a UNC path: directories whose path starts with \\\\FS01\\Finance.")).toBeInTheDocument();
    expect(screen.getByText("2 directories")).toBeInTheDocument();
    unmount();

    mockApi(() => body(undefined, { next_cursor: "c2", total: 5000, total_kind: "lower_bound", truncation: "Counting stopped at 5,000." }));
    render(<DirectoriesList />);
    expect(await screen.findByText(/At least 5,000 directories/)).toBeInTheDocument();
    expect(screen.queryByText(/Page 1 of/)).toBeNull();
    // A-7: a dataset limit says what to do next.
    expect(screen.getByText(/a search or a filter gives a smaller set that can be counted/)).toBeInTheDocument();
  });

  it("shows q_note when the server sends it, and says in the help how a term is read (A-R5)", async () => {
    mockApi(() => body(undefined, {}, { interpreted_as: "sid", interpretation: "Read as a SID.", q_note: "A SID names no directory, so nothing can match." }));
    const { unmount } = render(<DirectoriesList />);
    expect(await screen.findByText("A SID names no directory, so nothing can match.")).toBeInTheDocument();
    const help = document.querySelector("[data-search-help]")?.textContent ?? "";
    expect(help).toMatch(/A UNC path or a server name matches the start of the path; anything else is matched as part of the path, not case sensitive\./);
    unmount();

    // A name term has a list answer: no note.
    mockApi(() => body(undefined, {}, { interpreted_as: "name", interpretation: "Read as part of a directory path.", q_note: null }));
    render(<DirectoriesList />);
    expect(await screen.findByText("Read as part of a directory path.")).toBeInTheDocument();
    expect(document.querySelector("[data-q-note]")).toBeNull();
  });

  it("hides the extra columns until chosen, keeps the choice, and still sorts a hidden one", async () => {
    const api = mockApi(() => body());
    const user = userEvent.setup();
    const { unmount } = render(<DirectoriesList />);
    await screen.findByText("\\\\FS01\\HR");
    expect(screen.queryByRole("columnheader", { name: /Owner SID/ })).toBeNull();
    // A hidden column's key is still in the Sort menu.
    await user.selectOptions(screen.getByRole("combobox", { name: /^Sort/ }), "-owner_sid");
    await waitFor(() => expect(api.calls.at(-1)?.params.get("sort")).toBe("-owner_sid"));

    await user.click(screen.getByText("Columns"));
    await user.click(screen.getByRole("checkbox", { name: /Owner SID/ }));
    expect(await screen.findByRole("columnheader", { name: /Owner SID/ })).toBeInTheDocument();
    unmount();

    window.history.replaceState(null, "", "/resources/directories");
    render(<DirectoriesList />);
    expect(await screen.findByRole("columnheader", { name: /Owner SID/ })).toBeInTheDocument();
  });

  it("restarts with 'Link corrected' when the cursor or sort in the address is refused", async () => {
    window.history.replaceState(null, "", "/resources/directories#page=3");
    mockApi((call) => (call.params.get("cursor") === "x" ? envelope("invalid_cursor", 422, [{ field: "cursor", issue: "context" }]) : body(undefined, { next_cursor: "x", total: 60 })));
    render(<DirectoriesList />);
    expect(await screen.findByText("Link corrected.")).toBeInTheDocument();
  });
});

describe("where the Directories list sits", () => {
  it("is Resources then Directories in the trail", () => {
    expect(trailFor("/resources/directories")?.map((c) => c.label)).toEqual(["Overview", "Resources", "Directories"]);
  });
});
