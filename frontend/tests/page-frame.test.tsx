// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RouteBreadcrumbs } from "@/components/Breadcrumbs";
import { PageFrame, announceNavigation, pageLabel } from "@/components/PageFrame";
import { PendingNavProvider } from "@/components/PendingNav";
import { PrimaryNav } from "@/components/PrimaryNav";
import { NavMenuProvider } from "@/components/NavMenu";

// The rendered path, which Next moves in the same commit as the new page.
let rendered = "/identities/users";
vi.mock("next/navigation", () => ({ usePathname: () => rendered, useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _prefetch, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

/** A client-side link: Next's Link prevents the browser's own navigation, so the click arrives default-prevented. */
function followLink(link: HTMLElement): void {
  link.addEventListener("click", (event) => event.preventDefault(), { once: true });
  fireEvent.click(link);
}

function shell(children: React.ReactNode) {
  return (
    <NavMenuProvider>
      <PendingNavProvider>
        <PrimaryNav capabilities={["resources:read", "identities:read", "access:read", "risks:read", "changes:read", "collectors:read"]} />
        <RouteBreadcrumbs />
        <main>
          <PageFrame>{children}</PageFrame>
        </main>
      </PendingNavProvider>
    </NavMenuProvider>
  );
}

const usersBody = (
  <>
    <h1>Users</h1>
    <p>Matches any part of a display name.</p>
    <p>1885 users</p>
    <table>
      <tbody>
        <tr>
          <td>Nina Coleman</td>
        </tr>
      </tbody>
    </table>
    <a href="/identities/groups">Groups link</a>
    <a href="/identities/users?sort=name">Sort link</a>
  </>
);

describe("moving to another page (final fixes, a)", () => {
  it("names pages from the route map", () => {
    expect(pageLabel("/")).toBe("Overview");
    expect(pageLabel("/risks")).toBe("Findings");
    expect(pageLabel("/risks/finding/abc")).toBe("Finding");
    expect(pageLabel("/nowhere")).toBe("the page");
  });

  it("switches title, trail and sidebar item at once and shows only a loading indicator, none of the old page", async () => {
    rendered = "/identities/users";
    window.history.replaceState(null, "", "/identities/users");
    const view = render(shell(usersBody));
    expect(screen.getByRole("link", { name: "Users" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("navigation", { name: "Location" })).toHaveTextContent("OverviewUsers");

    // The response is held: the address and the rendered path stay on Users.
    followLink(screen.getByRole("link", { name: "Groups link" }));

    // New title, trail and highlighted item.
    expect(document.querySelector("h1.loading-title")).toHaveTextContent("Groups");
    expect(screen.getByRole("navigation", { name: "Location" })).toHaveTextContent("OverviewGroups");
    expect(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: "Groups" })).toHaveAttribute("aria-current", "page");
    expect(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: "Users" })).not.toHaveAttribute("aria-current");
    // A loading indicator, and nothing of the previous page's description, count or rows is visible.
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Loading groups…");
    expect(status).toHaveAttribute("data-spinner");
    expect(screen.queryByText("Matches any part of a display name.")).not.toBeVisible();
    expect(screen.queryByText("1885 users")).not.toBeVisible();
    expect(screen.queryByText("Nina Coleman")).not.toBeVisible();
    expect(screen.queryByRole("heading", { name: "Users" })).toBeNull(); // hidden from the accessibility tree too

    // The new page arrives.
    rendered = "/identities/groups";
    window.history.replaceState(null, "", "/identities/groups");
    view.rerender(shell(<h1>Groups</h1>));
    await waitFor(() => expect(document.querySelector("h1.loading-title")).toBeNull());
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(document.querySelector(".page-frame")).toBeVisible();
  });

  it("treats back and forward like a click: the address has moved but the page has not", () => {
    rendered = "/identities/users";
    window.history.replaceState(null, "", "/identities/users");
    render(shell(usersBody));
    window.history.replaceState(null, "", "/identities/groups");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(document.querySelector("h1.loading-title")).toHaveTextContent("Groups");
    expect(screen.queryByText("Nina Coleman")).not.toBeVisible();
  });

  it("a code-made page change (the search box) behaves the same; to the address it is already on, nothing happens", () => {
    rendered = "/identities/users";
    window.history.replaceState(null, "", "/identities/users");
    render(shell(usersBody));
    act(() => announceNavigation("/identities/users"));
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    act(() => announceNavigation("/search?q=nina"));
    expect(document.querySelector("h1.loading-title")).toHaveTextContent("Search");
    expect(screen.getByRole("status")).toHaveTextContent("Loading search…");
  });

  it("gives up after 15 s when no new page arrives, rather than leave the loading state", () => {
    vi.useFakeTimers();
    try {
      rendered = "/identities/users";
      window.history.replaceState(null, "", "/identities/users");
      render(shell(usersBody));
      followLink(screen.getByRole("link", { name: "Groups link" }));
      expect(document.querySelector(".page-frame")).toHaveAttribute("aria-busy", "true");
      act(() => {
        vi.advanceTimersByTime(15_000);
      });
      expect(document.querySelector(".page-frame")).toHaveAttribute("aria-busy", "false");
      expect(screen.getByText("Nina Coleman")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a change inside the same list (F-4 stays)", () => {
  it("keeps the rows, dimmed, under a Loading line, and clears when the address moves", async () => {
    rendered = "/identities/users";
    window.history.replaceState(null, "", "/identities/users");
    render(shell(usersBody));
    const frame = document.querySelector(".page-frame") as HTMLElement;

    followLink(screen.getByRole("link", { name: "Sort link" }));
    expect(frame).toHaveAttribute("aria-busy", "true");
    expect(frame).toBeVisible();
    expect(screen.getByText("Nina Coleman")).toBeVisible(); // the rows stay, dimmed
    expect(screen.getByRole("heading", { name: "Users" })).toBeVisible();
    expect(document.querySelector("h1.loading-title")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Loading Users…");
    expect(screen.getByRole("status")).not.toHaveAttribute("data-spinner");
    expect(screen.getByRole("link", { name: "Users" })).toHaveAttribute("aria-current", "page");

    window.history.replaceState(null, "", "/identities/users?sort=name");
    await waitFor(() => expect(frame).toHaveAttribute("aria-busy", "false"));
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("ignores a hash link, an external link and a link that opens elsewhere", () => {
    rendered = "/risks";
    window.history.replaceState(null, "", "/risks");
    render(
      shell(
        <>
          <a href="#top">Top</a>
          <a href="https://example.org/x">Away</a>
          <a href="/elsewhere" target="_blank">
            Elsewhere
          </a>
        </>,
      ),
    );
    const frame = document.querySelector(".page-frame") as HTMLElement;
    followLink(screen.getByRole("link", { name: "Top" }));
    followLink(screen.getByRole("link", { name: "Away" }));
    followLink(screen.getByRole("link", { name: "Elsewhere" })); // opens in another tab
    expect(frame).toHaveAttribute("aria-busy", "false");
  });
});
