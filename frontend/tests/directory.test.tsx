// @vitest-environment jsdom
/**
 * The Users and Groups directories: a server-paged listing the server searches, filters and sorts over the whole
 * directory, whose rows open the principal they name.
 */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ListedPrincipalView } from "@/lib/contracts";
import { principal } from "./factories";
import { envelope, mockApi, pageOf } from "./list-support";

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    prefetch,
    ...rest
  }: {
    children: React.ReactNode;
    href: string;
    prefetch?: boolean;
  }) => (
    // Recorded, not dropped: a list of principal links must not prefetch every one.
    <a href={href} data-prefetch={prefetch === false ? "off" : undefined} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
// The collection notice is covered in collection-notices.test.tsx.
vi.mock("@/lib/collection-notice", () => ({ collectionStatusOutsideDemo: vi.fn(() => Promise.resolve(null)) }));

import { currentViewer } from "@/lib/auth/current";
import GroupsDirectoryPage from "@/app/identities/groups/page";
import UsersDirectoryPage from "@/app/identities/users/page";

const listed = (over: Partial<ListedPrincipalView>): ListedPrincipalView => ({
  ...principal(over),
  direct_member_count: 0,
  direct_group_count: 0,
  ...over,
});

const ADA = listed({
  key: "S-1-5-21-1-2-3-1104",
  sid: "S-1-5-21-1-2-3-1104",
  kind: "user",
  is_group: false,
  display_name: "Ada Lovelace",
  sam_account_name: "ada",
  enabled: true,
  direct_group_count: 12,
});
const BOB = listed({
  key: "S-1-5-21-1-2-3-1105",
  sid: "S-1-5-21-1-2-3-1105",
  kind: "user",
  is_group: false,
  display_name: "bob",
  sam_account_name: "bob",
  enabled: false,
  direct_group_count: 9,
});
const FINANCE = listed({
  key: "S-1-5-21-1-2-3-1200",
  sid: "S-1-5-21-1-2-3-1200",
  kind: "domain_group",
  is_group: true,
  display_name: "Finance",
  group_scope: "global",
  direct_member_count: 3,
});
const ADMINS = listed({
  key: "fs01|S-1-5-32-544",
  sid: "S-1-5-32-544",
  host_key: "fs01",
  kind: "local_group",
  is_group: true,
  display_name: "Administrators",
  direct_member_count: 20,
});

let answer: (params: URLSearchParams) => unknown;
let api: ReturnType<typeof mockApi>;

beforeEach(() => {
  answer = () => pageOf([ADA, BOB]);
  api = mockApi((call) => answer(call.params));
  vi.mocked(currentViewer).mockResolvedValue({
    status: "signed-in",
    session: { accessToken: "token", expiresAt: "2099-01-01T00:00:00Z" },
    principal: { capabilities: ["identities:read"] },
  } as never);
});

/** The request that carries the list's own query (the first may be the unfiltered one that gives "of M"). */
const querying = (name: string, value?: string) =>
  api.calls.find((call) => call.params.has(name) && (value === undefined || call.params.get(name) === value));
const headerButton = (name: RegExp) => within(screen.getByRole("columnheader", { name })).getByRole("button");
const bodyRows = () => screen.getAllByRole("row").slice(1);
const firstName = () => within(bodyRows()[0] as HTMLElement).getByRole("rowheader").textContent;

describe("the users directory", () => {
  it("asks the server for one page of users in key order, not the whole domain", async () => {
    render(await UsersDirectoryPage());
    await screen.findAllByRole("row");

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Users");
    const call = api.calls[0];
    expect(call?.path).toBe("/api/v1/principals");
    expect(call?.params.get("kind")).toBe("users");
    expect(call?.params.get("sort")).toBe("principal_key");
    expect(call?.params.get("limit")).toBe("25");
    expect(bodyRows()).toHaveLength(2);
  });

  it("passes a name or a SID to the server as the search", async () => {
    window.history.replaceState(null, "", "/identities/users#q=S-1-5-21-1-2-3-1104");
    render(await UsersDirectoryPage());
    await screen.findAllByRole("row");

    expect(querying("q")?.params.get("q")).toBe("S-1-5-21-1-2-3-1104");
    expect(screen.getByRole("searchbox")).toHaveValue("S-1-5-21-1-2-3-1104");
  });

  it("does not send a one-character search (B3: the API takes 2 to 256 characters) and says why", async () => {
    window.history.replaceState(null, "", "/identities/users#q=a");
    render(await UsersDirectoryPage());

    expect(await screen.findByText(/Search needs at least 2 characters/)).toBeInTheDocument();
    expect(api.calls.some((c) => c.params.has("q"))).toBe(false);
  });

  it("opens a user by storage key", async () => {
    render(await UsersDirectoryPage());

    expect(await screen.findByRole("link", { name: "Ada Lovelace" })).toHaveAttribute(
      "href",
      "/identities/principal/S-1-5-21-1-2-3-1104",
    );
  });

  it("names a user alone, and gives the SID a column of its own, one line and whole", async () => {
    render(await UsersDirectoryPage());
    await screen.findAllByRole("row");

    const row = bodyRows()[0] as HTMLElement;
    expect(within(row).getByRole("rowheader").textContent).toBe("Ada Lovelace");
    const sid = within(row).getByText("S-1-5-21-1-2-3-1104");
    // Cut at its start, so the RID that tells it from its neighbours stays on screen.
    expect(sid).toHaveClass("identifier", "sid");
    expect(sid).toHaveAttribute("title", "S-1-5-21-1-2-3-1104");
  });

  it("sorts on the server, by the column's key, and shows the rows in the order it answers", async () => {
    answer = (params) => (params.get("sort") === "-direct_group_count" ? pageOf([BOB, ADA]) : pageOf([ADA, BOB]));
    render(await UsersDirectoryPage());
    await screen.findAllByRole("row");
    const user = userEvent.setup();
    expect(firstName()).toBe("Ada Lovelace");

    await user.click(headerButton(/^Direct groups/));

    await vi.waitFor(() => expect(firstName()).toContain("bob"));
    // The first click on a count is most first: the key goes to the server in that direction.
    expect(api.last().params.get("sort")).toBe("-direct_group_count");
    expect(screen.getByRole("columnheader", { name: /Direct groups/ })).toHaveAttribute("aria-sort", "descending");
  });

  it("sorts every data column it shows", async () => {
    render(await UsersDirectoryPage());
    await screen.findAllByRole("row");

    for (const name of [/^Name/, /^Account name/, /^User principal name/, /^SID/, /^Enabled/, /^Direct groups/]) {
      expect(within(screen.getByRole("columnheader", { name })).getByRole("button")).toBeInTheDocument();
    }
  });
});

describe("the groups directory", () => {
  beforeEach(() => {
    answer = () => pageOf([FINANCE, ADMINS]);
  });

  it("searches groups on the server and opens one by its key", async () => {
    window.history.replaceState(null, "", "/identities/groups#q=fin");
    render(await GroupsDirectoryPage());

    expect(await screen.findByRole("link", { name: "Administrators" })).toHaveAttribute(
      "href",
      "/identities/principal/fs01%7CS-1-5-32-544",
    );
    expect(api.calls[0]?.params.get("kind")).toBe("groups");
    expect(querying("q")?.params.get("q")).toBe("fin");
  });

  it("shows a group's scope in the Scope column, not under its name", async () => {
    render(await GroupsDirectoryPage());
    await screen.findAllByRole("row");

    const row = bodyRows()[0] as HTMLElement;
    expect(within(row).getByRole("rowheader").textContent).toBe("Finance");
    expect(within(row).getAllByRole("cell")[2]).toHaveTextContent("global");
  });

  it("says what was searched for, and offers to clear it, when nothing matched", async () => {
    window.history.replaceState(null, "", "/identities/groups#q=zzz");
    answer = () => pageOf([]);
    render(await GroupsDirectoryPage());

    expect(await screen.findByText("No groups match")).toBeInTheDocument();
    expect(screen.getByText("Search:").closest(".chip")).toHaveTextContent("zzz");
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeInTheDocument();
  });

  describe("Exclude local groups", () => {
    const filter = () => screen.getByRole("combobox", { name: "Local groups" });

    it("is off by default, and the server is asked for every group", async () => {
      render(await GroupsDirectoryPage());
      await screen.findAllByRole("row");

      expect(filter()).toHaveValue("");
      expect(api.calls[0]?.params.get("exclude_local")).toBeNull();
    });

    it("when chosen, has the server filter by kind, with the search kept and the page dropped", async () => {
      window.history.replaceState(null, "", "/identities/groups#q=fin&page=2");
      answer = (params) => (params.get("cursor") === null ? { ...pageOf([FINANCE], { next_cursor: "c2", total: 60 }) } : pageOf([ADMINS], { total: 60 }));
      render(await GroupsDirectoryPage());
      await screen.findAllByRole("row");

      await userEvent.setup().selectOptions(filter(), "1");

      await vi.waitFor(() => expect(api.last().params.get("exclude_local")).toBe("true"));
      expect(api.last().params.get("q")).toBe("fin");
      expect(window.location.hash).toContain("exclude_local=1");
      expect(window.location.hash).not.toContain("page=");
    });

    it("is not offered for users", async () => {
      render(await UsersDirectoryPage());
      await screen.findAllByRole("row");

      expect(screen.queryByRole("combobox", { name: "Local groups" })).toBeNull();
      expect(api.calls[0]?.params.get("exclude_local")).toBeNull();
    });

    it("keeps the reader's sort when the filter changes the rows", async () => {
      answer = (params) => {
        const rows = params.get("exclude_local") === "true" ? [FINANCE] : [FINANCE, ADMINS];
        return pageOf(params.get("sort") === "-direct_member_count" ? [...rows].reverse() : rows);
      };
      render(await GroupsDirectoryPage());
      await screen.findAllByRole("row");
      const user = userEvent.setup();

      await user.click(headerButton(/^Direct members/));
      await vi.waitFor(() => expect(firstName()).toBe("Administrators"));
      await user.selectOptions(filter(), "1");

      await vi.waitFor(() => expect(bodyRows()).toHaveLength(1));
      expect(api.last().params.get("sort")).toBe("-direct_member_count");
      expect(screen.getByRole("columnheader", { name: /Direct members/ })).toHaveAttribute("aria-sort", "descending");
    });

    it("carries an old ?q=&exclude_local=1&p= link into the fragment and asks for it", async () => {
      window.history.replaceState(null, "", "/identities/groups?q=fin&exclude_local=1");
      render(await GroupsDirectoryPage());
      await screen.findAllByRole("row");

      expect(window.location.search).toBe("");
      expect(querying("exclude_local", "true")?.params.get("q")).toBe("fin");
      expect(filter()).toHaveValue("1");
    });
  });

  it("restarts at page 1 and says so when the server refuses the cursor as stale", async () => {
    window.history.replaceState(null, "", "/identities/groups#page=2");
    let calls = 0;
    answer = (params) => {
      calls += 1;
      if (params.get("cursor") === "c2") return envelope("invalid_cursor", 422, [{ field: "cursor", issue: "stale" }]);
      return pageOf([FINANCE], { next_cursor: "c2", total: 60 });
    };
    render(await GroupsDirectoryPage());

    expect(await screen.findByText("Link corrected.")).toBeInTheDocument();
    await vi.waitFor(() => expect(window.location.hash).not.toContain("page="));
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(await screen.findByRole("link", { name: "Finance" })).toBeInTheDocument();
  });
});
