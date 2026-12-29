// @vitest-environment jsdom
/**
 * F5: the B3 API changes. Narrowing of the access lists (`server`, `path_prefix`, `share`) is a filter in the address
 * fragment, sent with every request; refusals state `cap`, `candidates` and `limit` and say "more than N" for a bound;
 * a name search under two characters is not sent; a cursor refused for its context restarts the list.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ReachList, ResourcePrincipalsList } from "@/components/lists/AccessLists";
import { PrincipalsList } from "@/components/lists/PrincipalsList";
import { principal, rights } from "./factories";
import { envelope, mockApi, pageOf } from "./list-support";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const reach = (name: string) => ({
  resource: { key: `\\\\fs01\\${name}`, path: `\\\\FS01\\${name}`, share_key: null, observed: true, owner_sid: null, dacl_present: true, dacl_protected: false, is_acl_boundary: true },
  share: null,
  access: true,
  outcome: "granted",
  rights: rights(),
  certainty: "certain",
  limiting_layer: "ntfs",
  conditions: [],
});
const holder = (name: string) => ({ principal: principal({ key: `S-1-5-21-1-2-3-${name}`, sid: `S-1-5-21-1-2-3-${name}`, display_name: name }), access: true, outcome: "granted", rights: rights(), certainty: "certain", limiting_layer: "ntfs", conditions: [], via: [] });
const TOKEN = { subject: principal(), assumption: "authenticated_user", access_path: "remote_smb", membership_complete: true, entries: [] };
const KEY = "S-1-5-21-1-2-3-1104";
const PATH = `/api/v1/access/principals/${KEY}/resources`;
const reachBody = (names: string[], page = {}) => ({ subject: principal(), access_path: "remote_smb", token: TOKEN, ...pageOf(names.map(reach), page) });
const header = (name: RegExp) => within(screen.getByRole("columnheader", { name })).getByRole("button");

beforeEach(() => {
  window.history.replaceState(null, "", "/identities/principal");
});

describe("narrowing a reach list", () => {
  it("is a filter: it joins the fragment, shows as a chip, and goes with the sort and the cursor", async () => {
    const api = mockApi((call) => reachBody(["alpha"], { next_cursor: call.params.get("cursor") === null ? "c2" : null, total: 60 }));
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/identities/principal#page=2");
    render(<ReachList principalKey={KEY} subject="directory" />);
    await screen.findAllByRole("row");

    await user.type(screen.getByRole("textbox", { name: "Server" }), "fs01");
    await user.type(screen.getByRole("textbox", { name: "Path prefix" }), "\\\\fs01\\data");
    await user.click(screen.getByRole("button", { name: "Narrow" }));

    await waitFor(() => expect(api.calls.at(-1)?.params.get("server")).toBe("fs01"));
    expect(window.location.hash).toContain("narrow.server=fs01");
    expect(window.location.hash).not.toContain("page=");
    expect(screen.getByText(/Narrowed to server:/)).toBeInTheDocument();
    expect(screen.getByText(/Narrowed to path prefix:/)).toBeInTheDocument();

    // A sorted request and a later page keep it.
    await user.click(header(/^Rights/));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("sort")).toBe("rights"));
    expect(api.calls.at(-1)?.params.get("path_prefix")).toBe("\\\\fs01\\data");
    await user.click(await screen.findByRole("button", { name: "Next page" }));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("cursor")).toBe("c2"));
    expect(api.calls.at(-1)?.params.get("server")).toBe("fs01");
    expect(api.calls.at(-1)?.params.get("sort")).toBe("rights");
    expect(api.calls.every((c) => c.params.get("server") === null || c.params.get("server") === "fs01")).toBe(true);
  });

  it("is restored from the address on return, and a chip removes it", async () => {
    window.history.replaceState(null, "", "/identities/principal#narrow.server=fs01&sort=access");
    const api = mockApi(() => reachBody(["alpha"]));
    const user = userEvent.setup();
    render(<ReachList principalKey={KEY} subject="directory" />);
    await screen.findAllByRole("row");
    expect(api.calls.every((c) => c.params.get("server") === "fs01" && c.path === PATH)).toBe(true);
    expect(screen.getByRole("textbox", { name: "Server" })).toHaveValue("fs01");

    await user.click(screen.getByRole("button", { name: "Remove narrowing Server" }));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("server")).toBeNull());
    expect(window.location.hash).not.toContain("narrow.");
    expect(window.location.hash).toContain("sort=access");
  });

  it("offers server and share for shares, never a path", async () => {
    const api = mockApi(() => reachBody(["alpha"]));
    const user = userEvent.setup();
    render(<ReachList principalKey={KEY} subject="share" />);
    await screen.findAllByRole("row");
    expect(screen.queryByRole("textbox", { name: "Path prefix" })).toBeNull();
    await user.type(screen.getByRole("textbox", { name: "Share" }), "fin");
    await user.click(screen.getByRole("button", { name: "Narrow" }));
    await waitFor(() => expect(api.calls.at(-1)?.params.get("share")).toBe("fin"));
    expect(api.calls.at(-1)?.path).toBe(`/api/v1/access/principals/${KEY}/shares`);
  });

  it("answers an unknown value with the normal empty state, naming the narrowing", async () => {
    window.history.replaceState(null, "", "/identities/principal#narrow.server=nosuch");
    mockApi(() => reachBody([], { total: 0 }));
    render(<ReachList principalKey={KEY} subject="directory" />);
    expect(await screen.findByText(/No directories match/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing matches the narrowing \(server nosuch\)/)).toBeInTheDocument();
  });
});

describe("refusal facts", () => {
  const refuse = (details: Record<string, unknown>) =>
    mockApi((call) =>
      call.params.get("sort") === "access"
        ? envelope("sort_not_available", 422, [{ field: "sort", issue: "candidate_limit", ...details }])
        : { access_path: "remote_smb", share: null, token: TOKEN, enumeration: { complete: true, unlisted_trustees: [] }, findings: [], ...pageOf(["alpha"].map(holder)) },
    );

  it("says 'more than N', never N, when the candidates are a bound", async () => {
    refuse({ limit: "cap", cap: 5000, candidates: 5001, candidates_exact: false, narrowing: ["a name key (sort=key, sort=identity or sort=through)", "members=users"] });
    const user = userEvent.setup();
    render(<ResourcePrincipalsList resourceKey={"\\\\fs01\\finance"} />);
    await screen.findAllByRole("row");
    await user.click(header(/^Access/));
    expect(await screen.findByText(/\(limit 5,000, more than 5,000 found\)/)).toBeInTheDocument();
    expect(screen.queryByText(/5,001/)).toBeNull();
    // R-10: the notice names the on-screen control, not the API syntax.
    expect(screen.getByText(/set Members to Accounts only/)).toBeInTheDocument();
  });

  it("offers members=users and the name keys as controls of the list", async () => {
    const api = refuse({ limit: "cap", cap: 5000, candidates: 5001, candidates_exact: false });
    const user = userEvent.setup();
    render(<ResourcePrincipalsList resourceKey={"\\\\fs01\\finance"} />);
    await screen.findAllByRole("row");
    await user.selectOptions(screen.getByRole("combobox", { name: "Members" }), "Accounts only");
    await waitFor(() => expect(api.calls.at(-1)?.params.get("members")).toBe("users"));
    const sort = screen.getByRole("combobox", { name: "Sort" });
    expect(within(sort).getAllByRole("option").map((o) => o.getAttribute("value"))).toEqual(expect.arrayContaining(["key", "identity", "through"]));
  });

  it("states an exact count as found", async () => {
    refuse({ limit: "cap", cap: 5000, candidates: 7200, narrowing: ["name one server"] });
    const user = userEvent.setup();
    render(<ResourcePrincipalsList resourceKey={"\\\\fs01\\finance"} />);
    await screen.findAllByRole("row");
    await user.click(header(/^Access/));
    expect(await screen.findByText(/\(limit 5,000, 7,200 found\)/)).toBeInTheDocument();
  });

  it("restarts at the first page, saying the link was corrected, when a cursor is refused for its context", async () => {
    window.history.replaceState(null, "", "/identities/principal#page=2&narrow.server=fs01");
    mockApi((call) =>
      call.params.get("cursor") === "c2"
        ? envelope("invalid_cursor", 422, [{ field: "cursor", issue: "context" }])
        : reachBody(["alpha"], { next_cursor: "c2", total: 60 }),
    );
    render(<ReachList principalKey={KEY} subject="directory" />);
    expect(await screen.findByText("Link corrected.")).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).not.toContain("page="));
    expect(window.location.hash).toContain("narrow.server=fs01");
    expect(await screen.findByText(/FS01\\alpha/)).toBeInTheDocument();
  });
});

describe("the principals directory search", () => {
  const listed = pageOf([]);

  it("does not send a one-character term, and says why; two characters are sent", async () => {
    const api = mockApi(() => listed);
    const user = userEvent.setup();
    render(<PrincipalsList kind="users" />);
    await waitFor(() => expect(api.calls.length).toBeGreaterThan(0));
    const before = api.calls.length;

    await user.type(screen.getByRole("searchbox"), "a");
    expect(await screen.findByText(/Search needs at least 2 characters/)).toBeInTheDocument();
    expect(api.calls.slice(before).some((c) => c.params.has("q"))).toBe(false);

    await user.type(screen.getByRole("searchbox"), "l");
    await waitFor(() => expect(api.calls.at(-1)?.params.get("q")).toBe("al"));
  });

  it("explains the substring rule and the DOMAIN\\name rule", async () => {
    mockApi(() => listed);
    render(<PrincipalsList kind="users" />);
    const help = await screen.findByText(/Search finds text anywhere in/);
    expect(help.textContent).toMatch(/at least 2 characters/);
    expect(help.textContent).toMatch(/DOMAIN\\name matches on the part after the backslash/);
    expect(help.textContent).not.toMatch(/start/i);
  });
});
