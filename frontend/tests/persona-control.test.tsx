// @vitest-environment jsdom
/**
 * The header's persona control (owner decision, shell and sign-in): CSW's pattern over ADG's existing development login.
 * It adds no account, role or permission: each choice posts the same body the old /login buttons posted, and the labels
 * are presentation only.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PersonaControl } from "@/components/PersonaControl";
import { DEFAULT_ACCOUNTS, accountOptionLabel, rolesStatement } from "@/lib/auth/accounts";

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }), usePathname: () => "/" }));

const fetchSpy = vi.fn(() => Promise.resolve(Response.json({ principal: {}, signedOut: true })));
const ACCOUNTS = Object.keys(DEFAULT_ACCOUNTS);

beforeEach(() => {
  push.mockClear();
  refresh.mockClear();
  fetchSpy.mockClear();
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => vi.unstubAllGlobals());

describe("signed out", () => {
  it("says Not signed in, labels the list, and offers each account as <Display name> (<Role>)", () => {
    render(<PersonaControl accounts={ACCOUNTS} signedIn={null} enterprise={false} />);
    expect(screen.getByText("Not signed in")).toBeInTheDocument();
    const list = screen.getByLabelText("Demo persona") as HTMLSelectElement;
    expect([...list.options].map((o) => o.textContent)).toEqual([
      "Choose a demo persona",
      "Development Viewer (Viewer)",
      "Development Auditor (Auditor)",
      "Development Administrator (Admin)",
      "Development Reviewer (Reviewer)",
      "Development Governance Administrator (Governance admin)",
      "Development Remediation Planner (Remediation planner)",
      "Development Remediation Approver (Remediation approver)",
    ]);
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
  });

  it("signs in by posting the chosen account to the existing development login, then refreshes the shell", async () => {
    render(<PersonaControl accounts={ACCOUNTS} signedIn={null} enterprise={false} />);
    fireEvent.change(screen.getByLabelText("Demo persona"), { target: { value: "auditor" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Sign in" })));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith("/api/auth/dev-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "auditor" }),
      signal: expect.any(AbortSignal),
    });
    expect(refresh).toHaveBeenCalled();
  });

  it("says why when the sign-in is refused, and stays signed out", async () => {
    fetchSpy.mockImplementationOnce(() => Promise.resolve(Response.json({ detail: "No development account named 'x'." }, { status: 404 })));
    render(<PersonaControl accounts={ACCOUNTS} signedIn={null} enterprise={false} />);
    fireEvent.change(screen.getByLabelText("Demo persona"), { target: { value: "viewer" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Sign in" })));
    expect(screen.getByRole("alert")).toHaveTextContent("No development account");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("offers an account outside the default list under its own name, with no role claimed", () => {
    expect(accountOptionLabel("ops-lead")).toBe("ops-lead");
    expect(rolesStatement([])).toBe("no role");
  });
});

describe("signed in", () => {
  it("says Signed in as <Name> (Role) with the API's own name and roles, and signs out through the existing logout", async () => {
    render(<PersonaControl accounts={ACCOUNTS} signedIn={{ name: "Development Governance Administrator", roles: ["governance_admin"] }} enterprise={false} />);
    expect(screen.getByText(/Signed in as/).closest("p")).toHaveTextContent("Signed in as Development Governance Administrator (Governance admin)");
    expect(screen.queryByLabelText("Demo persona")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Sign out" })));
    expect(fetchSpy).toHaveBeenCalledWith("/api/auth/logout", { method: "POST" });
    expect(push).toHaveBeenCalledWith("/");
  });
});

describe("sign-out that fails (owner correction j)", () => {
  const SIGNED_IN = { name: "Development Viewer", roles: ["viewer"] };

  it.each([
    ["a non-2xx answer", () => Promise.resolve(new Response("{}", { status: 500 }))],
    ["a network error", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("does not report success after %s: stays signed in, says so in a polite live region, reads the session again", async (_name, answer) => {
    fetchSpy.mockImplementationOnce(answer as never);
    render(<PersonaControl accounts={ACCOUNTS} signedIn={SIGNED_IN} enterprise={false} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Sign out" })));
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveTextContent("Sign-out failed. You are still signed in. Try again.");
    expect(screen.getByText(/Signed in as/).closest("p")).toHaveTextContent("Signed in as Development Viewer");
    expect(screen.getByRole("button", { name: "Sign out" })).toBeEnabled();
    expect(push).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
  });

  it("says nothing before anything fails", () => {
    render(<PersonaControl accounts={ACCOUNTS} signedIn={SIGNED_IN} enterprise={false} />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });
});

describe("no account to choose (the viewer-only demo)", () => {
  it("LT-1: shows Not signed in and no persona list or Sign in button", () => {
    render(<PersonaControl accounts={[]} signedIn={null} enterprise={false} />);
    expect(screen.getByText("Not signed in")).toBeInTheDocument();
    expect(screen.queryByLabelText("Demo persona")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });
});

describe("enterprise deployment", () => {
  it("has no persona list: one Sign in that goes to the identity provider", () => {
    render(<PersonaControl accounts={[]} signedIn={null} enterprise />);
    expect(screen.queryByLabelText("Demo persona")).toBeNull();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/api/auth/oidc/start");
  });
});

describe("Sign in for an enterprise deployment", () => {
  afterEach(() => {
    document.cookie = "adg_oidc_return=; Max-Age=0";
    window.history.pushState({}, "", "/");
  });

  it("is still a link to the sign-in start, with no path in its address", () => {
    render(<PersonaControl accounts={[]} signedIn={null} enterprise />);
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/api/auth/oidc/start");
  });

  it("stores the page, filters and fragment in a cookie when clicked, and does not stop the navigation", () => {
    window.history.pushState({}, "", "/identities/users?sort=-name#q=contractor");
    const writes: string[] = [];
    const cookie = vi.spyOn(document, "cookie", "set").mockImplementation((value) => void writes.push(value));
    render(<PersonaControl accounts={[]} signedIn={null} enterprise />);

    // Seen after the link's own handler has run; then stopped, so jsdom does not try to navigate.
    let followed = false;
    const watch = (event: Event) => {
      followed = !event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener("click", watch);
    fireEvent.click(screen.getByRole("link", { name: "Sign in" }));
    document.removeEventListener("click", watch);

    expect(followed).toBe(true); // the handler did not prevent the browser from following the link
    expect(writes).toEqual([
      `adg_oidc_return=${encodeURIComponent("/identities/users?sort=-name#q=contractor")}; Path=/api/auth/oidc; Max-Age=300; SameSite=Lax`,
    ]);
    cookie.mockRestore();
  });
});
