// @vitest-environment jsdom
/**
 * Breadcrumbs (D-ADG-12): one component and one route map; a list crumb returns to the list as it was left.
 */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

let pathname = "/";
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));
vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { Breadcrumbs, CrumbLeaf, ListStateMemory, RouteBreadcrumbs } from "@/components/Breadcrumbs";
import { composerQuery } from "@/lib/access-view";
import { drawsOwnTrail, trailFor } from "@/lib/breadcrumbs";
import { rememberedFragment, rememberFragment } from "@/lib/list-return";
import { NAV_ITEMS } from "@/lib/nav";

beforeEach(() => {
  sessionStorage.clear();
});

describe("the route map", () => {
  it("has no trail on Overview or sign-in, and none it would have to guess", () => {
    expect(trailFor("/")).toBeNull();
    expect(trailFor("/login")).toBeNull();
    expect(trailFor("/nowhere/at/all")).toBeNull();
  });

  it("ends in the current page as text and starts at Overview", () => {
    expect(trailFor("/risks")).toEqual([{ label: "Overview", href: "/" }, { label: "Findings", href: null }]);
    const trail = trailFor("/changes/compare") ?? [];
    expect(trail.map((c) => [c.label, c.href])).toEqual([["Overview", "/"], ["Changes", "/changes"], ["Compare", null]]);
    expect(trail[1]?.list).toBe(true);
  });

  it("names the record when the page knows it, and the noun until then", () => {
    expect(trailFor("/identities/principal/S-1-5-21-1/groups")?.at(-1)?.label).toBe("Identity");
    expect(trailFor("/identities/principal/S-1-5-21-1/groups", "Finance Editors")?.at(-1)?.label).toBe("Finance Editors");
    expect(trailFor("/risks/finding/abc")?.map((c) => c.label)).toEqual(["Overview", "Findings", "Finding"]);
  });

  it("leaves the pages that draw their own trail alone", () => {
    for (const path of ["/resources/server", "/resources/share", "/resources/directory", "/governance/campaigns/c1", "/governance/items/i1"]) {
      expect(drawsOwnTrail(path), path).toBe(true);
      expect(trailFor(path), path).toBeNull();
    }
  });

  it("covers every section the navigation offers", () => {
    for (const item of NAV_ITEMS.filter((i) => i.href !== "/")) {
      expect(trailFor(item.href), item.id).not.toBeNull();
    }
  });
});

describe("the breadcrumb component", () => {
  it("is a labelled landmark whose last crumb is the current page", () => {
    render(<Breadcrumbs crumbs={[{ label: "Overview", href: "/" }, { label: "Findings", href: null }]} />);
    const nav = screen.getByRole("navigation", { name: "Location" });
    expect(nav).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Overview" })).toHaveAttribute("href", "/");
    expect(screen.getByText("Findings")).toHaveAttribute("aria-current", "page");
  });

  it("returns to a list with the filters, search, sort and page it was left with", () => {
    rememberFragment("/risks", "#severity=critical&q=payroll&sort=-severity&page=3");
    render(<Breadcrumbs crumbs={[{ label: "Findings", href: "/risks", list: true }, { label: "Finding", href: null }]} />);
    expect(screen.getByRole("link", { name: "Findings" })).toHaveAttribute("href", "/risks#severity=critical&q=payroll&sort=-severity&page=3");
  });

  it("links a list never opened, or a crumb that is not a list, plainly", () => {
    render(
      <Breadcrumbs
        crumbs={[
          { label: "Overview", href: "/" },
          { label: "Findings", href: "/risks", list: true },
          { label: "Server", href: "/resources/server", list: false },
          { label: "Here", href: null },
        ]}
      />,
    );
    expect(screen.getByRole("link", { name: "Findings" })).toHaveAttribute("href", "/risks");
    rememberFragment("/resources/server", "#x=1");
    expect(screen.getByRole("link", { name: "Server" })).toHaveAttribute("href", "/resources/server");
  });

  it("draws the shell's trail from the route, and a page names its record", () => {
    pathname = "/identities/principal/S-1-5-21-1";
    render(
      <>
        <RouteBreadcrumbs />
        <CrumbLeaf label="Finance Editors" />
      </>,
    );
    expect(screen.getByText("Finance Editors")).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Identities" })).toHaveAttribute("href", "/identities");
  });

  it("returns a record to the narrower list its page names (a user to Users, a group to Groups)", () => {
    pathname = "/identities/principal/S-1-5-21-1";
    render(
      <>
        <RouteBreadcrumbs />
        <CrumbLeaf label="Finance Editors" within={{ label: "Groups", href: "/identities/groups" }} />
      </>,
    );
    expect(screen.getByRole("link", { name: "Groups" })).toHaveAttribute("href", "/identities/groups");
    expect(screen.queryByRole("link", { name: "Identities" })).not.toBeInTheDocument();
    expect(screen.getByText("Finance Editors")).toHaveAttribute("aria-current", "page");
  });

  it("is Overview > Users on the Users list, and a record adds a right-aligned Back to Users that restores the list", () => {
    expect(trailFor("/identities/users")?.map((c) => c.label)).toEqual(["Overview", "Users"]);
    rememberFragment("/identities/users", "#q=nina&sort=name");
    pathname = "/identities/principal/S-1-5-21-1";
    render(
      <>
        <RouteBreadcrumbs />
        <CrumbLeaf label="Nina Coleman" within={{ label: "Users", href: "/identities/users" }} />
      </>,
    );
    expect(screen.getAllByRole("link", { name: "Users" }).map((l) => l.getAttribute("href"))).toEqual(["/identities/users#q=nina&sort=name"]);
    expect(screen.getByRole("link", { name: "Back to Users" })).toHaveAttribute("href", "/identities/users#q=nina&sort=name");
    expect(screen.getByRole("link", { name: "Back to Users" })).toHaveClass("breadcrumb-back");
  });

  it("a record inside a record (a directory in a share) goes back to the nearest list, as the reader left it", () => {
    rememberFragment("/resources/directories", "#q=acq");
    render(
      <Breadcrumbs
        crumbs={[
          { label: "Overview", href: "/" },
          { label: "Resources", href: "/resources", list: true },
          { label: "Directories", href: "/resources/directories", list: true },
          { label: "GP-ACQ-FS01", href: "/resources/server?key=gp-acq-fs01" },
          { label: "Acquisitions", href: "/resources/share?key=gp-acq-fs01%7Cacquisitions" },
          { label: "Acquisitions (root directory)", href: null },
        ]}
      />,
    );
    expect(screen.getByRole("link", { name: "Back to Directories" })).toHaveAttribute("href", "/resources/directories#q=acq");
  });

  it("offers no Back link on a list page", () => {
    pathname = "/identities/users";
    render(<RouteBreadcrumbs />);
    expect(screen.queryByRole("link", { name: /^Back to/ })).toBeNull();
  });

  it("draws nothing on Overview", () => {
    pathname = "/";
    const { container } = render(<RouteBreadcrumbs />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("remembering a list's state", () => {
  it("stores only an address fragment, per list path, and ignores anything else", () => {
    rememberFragment("/risks", "#severity=high");
    expect(rememberedFragment("/risks")).toBe("#severity=high");
    expect(rememberedFragment("/changes")).toBe("");
    sessionStorage.setItem("ebm.adg.listreturn./risks", "javascript:alert(1)");
    expect(rememberedFragment("/risks")).toBe("");
    rememberFragment("/risks", "#a=1");
    rememberFragment("/risks", "");
    expect(rememberedFragment("/risks")).toBe("");
  });

  it("records the list's fragment when a link is followed, before the address changes", async () => {
    window.history.replaceState(null, "", "/risks#sort=-severity&page=2");
    render(
      <>
        <ListStateMemory />
        <a href="/somewhere" onClick={(e) => e.preventDefault()}>
          open
        </a>
      </>,
    );
    await act(async () => {
      await userEvent.click(screen.getByRole("link", { name: "open" }));
    });
    expect(rememberedFragment("/risks")).toBe("#sort=-severity&page=2");
  });

  it("a click on a nested list remembers its fragment under path plus identifying query (RD-3)", async () => {
    window.history.replaceState(null, "", "/resources/server?key=a#sort=-name");
    render(
      <>
        <ListStateMemory />
        <a href="/somewhere" onClick={(e) => e.preventDefault()}>
          open
        </a>
      </>,
    );
    await act(async () => {
      await userEvent.click(screen.getByRole("link", { name: "open" }));
    });
    expect(rememberedFragment("/resources/server?key=a")).toBe("#sort=-name");
    expect(rememberedFragment("/resources/server?key=b")).toBe("");
    window.history.replaceState(null, "", "/");
  });

  it("does not fail when storage is refused", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => rememberFragment("/risks", "#a=1")).not.toThrow();
    spy.mockRestore();
  });
});

describe("returning to the Access composer", () => {
  it("is the Access crumb of the explain and investigate addresses, carrying their question", () => {
    expect(trailFor("/access/explain")?.[1]).toMatchObject({ label: "Access", href: "/access", composer: true });
    expect(trailFor("/access/investigate")?.[1]).toMatchObject({ label: "Access", href: "/access", composer: true });
  });

  it("carries the question and makes the view the address opened on explicit", () => {
    expect(composerQuery("/access/explain", "?principal=S-1&resource=%5C%5Cfs01%5Cx&host=fs01")).toBe(
      "?principal=S-1&resource=%5C%5Cfs01%5Cx&host=fs01&view=answer",
    );
    expect(composerQuery("/access/investigate", "?principal=S-1&resource=r")).toBe("?principal=S-1&resource=r&view=investigation");
    expect(composerQuery("/access", "?principal=S-1&resource=r&view=paths")).toBe("?principal=S-1&resource=r&view=paths");
  });

  it("carries a view only the composer knows, and nothing for an address without a question", () => {
    expect(composerQuery("/access/explain", "?principal=S-1&resource=r&view=nonsense")).toBe("?principal=S-1&resource=r&view=answer");
    expect(composerQuery("/access/explain", "")).toBe("");
    expect(composerQuery("/risks", "?principal=S-1&resource=r")).toBe("");
  });

  it("links the Access crumb with the current question", () => {
    window.history.replaceState(null, "", "/access/explain?principal=S-1&resource=r");
    pathname = "/access/explain";
    render(<RouteBreadcrumbs />);
    expect(screen.getByRole("link", { name: "Access" })).toHaveAttribute("href", "/access?principal=S-1&resource=r&view=answer");
  });
});
