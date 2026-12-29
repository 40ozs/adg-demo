// @vitest-environment jsdom
/**
 * A-R4: the Shares list at /resources/shares, against GET /api/v1/shares as built by lane B5: server sort on the 13 keys of
 * the row view, totals, paging, configurable columns, fragment state, the server narrowing, the server's interpretation
 * sentence and q_note as given, links to the share and to an access investigation of its root directory.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ALL_SHARE_COLUMNS, AllSharesList } from "@/components/lists/ResourceLists";
import { accessHref } from "@/lib/access-view";
import { trailFor } from "@/lib/breadcrumbs";
import { shareHref } from "@/lib/resources";
import { shareSummary } from "./factories";
import { envelope, mockApi, pageOf } from "./list-support";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const row = (name: string, server = "fs01") => shareSummary({ key: `${server}|${name.toLowerCase()}`, server_key: server, name, unc_path: `\\\\${server.toUpperCase()}\\${name}` });
const body = (rows = [row("Finance"), row("HR")], page = {}, extra = {}) => ({ ...pageOf(rows, page), ...extra });
const header = (name: RegExp) => within(screen.getByRole("columnheader", { name })).getByRole("button");
const names = () => screen.getAllByRole("row").slice(1).map((r) => within(r).getByRole("rowheader").textContent);

// The 13 keys B5 sorts shares by (its report: each is a ShareSummary field).
const KEYS = ["key", "server_key", "name", "share_type", "local_path", "description", "concurrent_user_limit", "caching_mode", "is_special", "is_hidden", "is_administrative", "carries_file_permissions", "unc_path"];

beforeEach(() => {
  window.history.replaceState(null, "", "/resources/shares");
  localStorage.clear();
  sessionStorage.clear();
});

describe("the Shares list", () => {
  it("reads /api/v1/shares in the default order, key ascending", async () => {
    const api = mockApi(() => body());
    render(<AllSharesList />);
    await screen.findByText("HR");
    expect(api.calls[0]?.path).toBe("/api/v1/shares");
    expect(api.calls[0]?.params.get("sort")).toBe("key");
    expect(names()).toEqual(["Finance", "HR"]);
  });

  it("has a server-sorted column for each of the 13 keys, and no other sort", () => {
    const keys = ALL_SHARE_COLUMNS.flatMap((c) => (c.sortKey === undefined ? [] : [c.sortKey]));
    expect([...keys].sort()).toEqual([...KEYS].sort());
    expect(ALL_SHARE_COLUMNS.filter((c) => c.sortKey === undefined).map((c) => c.id)).toEqual(["investigate"]);
    for (const c of ALL_SHARE_COLUMNS) if (c.sortKey !== undefined) expect(c.sortKey).toBe(c.id);
    for (const field of Object.keys(shareSummary())) expect(KEYS, field).toContain(field);
  });

  it("asks the server to sort by a clicked column, and sorts nothing itself", async () => {
    const api = mockApi((call) => body(call.params.get("sort") === "-server_key" ? [row("Zed", "fs02"), row("Alpha", "fs01")] : [row("Alpha", "fs01"), row("Zed", "fs02")]));
    render(<AllSharesList />);
    await screen.findByText("Zed");
    await userEvent.setup().click(header(/^Server/));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("sort")).toBe("server_key"));
    await userEvent.setup().click(header(/^Server/));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("sort")).toBe("-server_key"));
    await waitFor(() => expect(names()).toEqual(["Zed", "Alpha"]));
    expect(window.location.hash).toContain("sort=-server_key");
  });

  it("links each row to its share, its server and an access investigation of the directory it publishes", async () => {
    mockApi(() => body([row("Finance")]));
    render(<AllSharesList />);
    expect(await screen.findByRole("link", { name: "Finance" })).toHaveAttribute("href", shareHref("fs01|finance"));
    expect(screen.getByRole("link", { name: "fs01" })).toHaveAttribute("href", "/resources/server?key=fs01");
    const investigate = screen.getByRole("link", { name: "Investigate access" });
    expect(investigate).toHaveAttribute("href", accessHref({ principal: "", resource: "\\\\FS01\\Finance", host: "", accessPath: "remote_smb" }, "investigation"));
  });

  it("narrows to one server as a removable chip that travels with the sort and the page", async () => {
    const api = mockApi(() => body());
    const user = userEvent.setup();
    render(<AllSharesList />);
    await screen.findByText("HR");
    await user.type(screen.getByRole("textbox", { name: "Server" }), "fs02");
    await user.click(screen.getByRole("button", { name: "Narrow" }));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("server")).toBe("fs02"));
    expect(api.calls.at(-1)?.params.get("sort")).toBe("key");
    expect(window.location.hash).toContain("narrow.server=fs02");
    await user.click(screen.getByRole("button", { name: "Remove narrowing Server" }));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("server")).toBeNull());
  });

  it("restores q, narrowing, sort and page from the address (Back, reload), and applies the q rule", async () => {
    window.history.replaceState(null, "", "/resources/shares#q=fin&sort=-name&narrow.server=fs01");
    const api = mockApi(() => body());
    const user = userEvent.setup();
    render(<AllSharesList />);
    await screen.findByText("HR");
    await waitFor(() => expect(api.calls.at(-1)?.params.get("q")).toBe("fin"));
    expect([api.calls.at(-1)?.params.get("sort"), api.calls.at(-1)?.params.get("server")]).toEqual(["-name", "fs01"]);
    const box = screen.getByRole("searchbox");
    await user.clear(box);
    await user.type(box, "f");
    expect(await screen.findByText("Search needs at least 2 characters")).toBeInTheDocument();
  });

  it("prints the server's interpretation and q_note as given, the exact total, and says what the search reads", async () => {
    mockApi(() => body(undefined, { total: 2 }, { interpreted_as: "sid", interpretation: "Read as a SID.", q_note: "A SID names no share, so nothing can match." }));
    render(<AllSharesList />);
    expect(await screen.findByText("Read as a SID.")).toBeInTheDocument();
    expect(screen.getByText("A SID names no share, so nothing can match.")).toBeInTheDocument();
    expect(screen.getByText("2 shares")).toBeInTheDocument();
    expect(document.querySelector("[data-search-help]")?.textContent).toMatch(/\\\\server for every share on that server/);
  });

  it("hides the extra columns until chosen and still sorts a hidden one", async () => {
    const api = mockApi(() => body());
    const user = userEvent.setup();
    render(<AllSharesList />);
    await screen.findByText("HR");
    expect(screen.queryByRole("columnheader", { name: /Caching/ })).toBeNull();
    await user.selectOptions(screen.getByRole("combobox", { name: /^Sort/ }), "-caching_mode");
    await waitFor(() => expect(api.calls.at(-1)?.params.get("sort")).toBe("-caching_mode"));
    await user.click(screen.getByText("Columns"));
    await user.click(screen.getByRole("checkbox", { name: /Caching/ }));
    expect(await screen.findByRole("columnheader", { name: /Caching/ })).toBeInTheDocument();
  });

  it("restarts with 'Link corrected' when the cursor in the address is refused", async () => {
    window.history.replaceState(null, "", "/resources/shares#page=3");
    mockApi((call) => (call.params.get("cursor") === "x" ? envelope("invalid_cursor", 422, [{ field: "cursor", issue: "context" }]) : body(undefined, { next_cursor: "x", total: 60 })));
    render(<AllSharesList />);
    expect(await screen.findByText("Link corrected.")).toBeInTheDocument();
  });
});

describe("where the Shares list sits", () => {
  it("is Resources then Shares in the trail", () => {
    expect(trailFor("/resources/shares")?.map((c) => c.label)).toEqual(["Overview", "Resources", "Shares"]);
  });
});
