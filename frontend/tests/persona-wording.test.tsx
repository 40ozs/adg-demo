// @vitest-environment jsdom
/**
 * A-6: what the UI says about demo accounts, visitors and sign-in kinds is accurate for ADG's four kinds (A-R2):
 * development demo accounts are real sessions with the listed roles; ADG has no presentation-only personas; an
 * anonymous visitor is read-only (viewer level, assigned by the server); enterprise users sign in through the
 * organization's identity provider.
 */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DemoLanding } from "@/components/DemoLanding";
import { SignInModeProvider } from "@/components/SignInMode";
import { SignedOutNotice } from "@/components/SignedOutNotice";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/" }));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

const signedOut = { status: "signed-out", reason: "no-session" } as never;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("development demo accounts", () => {
  it("are said to be real sessions with the listed roles, and ADG to have no presentation-only personas", () => {
    render(<SignedOutNotice viewer={signedOut} />);
    expect(screen.getByText(/each is a real session with the roles listed, and ADG has no presentation-only personas/)).toBeInTheDocument();
  });

  it("the public demo's other accounts are real accounts and naming one grants nothing", () => {
    render(<DemoLanding account="viewer" others />);
    expect(screen.getByText(/Each is a real account with its own roles, and choosing a name grants nothing until you sign in/)).toBeInTheDocument();
    expect(screen.getByText(/read-only here because this demo stores nothing, not because an account lacks rights/)).toBeInTheDocument();
  });

  it("LT-1: the landing says nothing of other accounts when the server offers none", () => {
    render(<DemoLanding account="viewer" others={false} />);
    expect(screen.getByRole("button", { name: "Explore the demo" })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/other demo accounts|planner/);
  });

  it("the one-click entry opens a real session with the viewer account; it does not call that a visitor", () => {
    render(<DemoLanding account="viewer" others />);
    expect(screen.getByText(/opens a real\s+session with the demo's viewer account/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/visitor account|signs you in as a visitor/);
  });
});

describe("when nobody can sign in (the auth config or the API is down)", () => {
  it("says so and never tells the reader to choose a persona", () => {
    render(
      <SignInModeProvider mode="unavailable">
        <SignedOutNotice viewer={signedOut} />
      </SignInModeProvider>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("ADG cannot reach its API. Nobody can sign in until the API answers.");
    expect(document.body.textContent).not.toMatch(/Choose a demo persona|Sign in to view/);
  });
});

describe("enterprise users", () => {
  it("sign in through the organization's identity provider, and their roles come from it", () => {
    render(
      <SignInModeProvider mode="enterprise">
        <SignedOutNotice viewer={signedOut} />
      </SignInModeProvider>,
    );
    expect(screen.getByText(/Enterprise users sign in only through the organization's identity provider/)).toBeInTheDocument();
    expect(screen.getByText(/role or group assignment in that provider/)).toBeInTheDocument();
    // An enterprise deployment has no persona list to choose from.
    expect(document.body.textContent).not.toMatch(/Choose a demo persona/);
  });

  it("are told that signing out of ADG does not sign them out of the provider, and no one else is", () => {
    const said = /Signing out of ADG does not sign you out of your organization's sign-in provider\. On a shared computer, sign out there too\./;
    const { unmount } = render(
      <SignInModeProvider mode="enterprise">
        <SignedOutNotice viewer={signedOut} />
      </SignInModeProvider>,
    );
    expect(screen.getByText(said)).toBeInTheDocument();
    unmount();

    render(<SignedOutNotice viewer={signedOut} />);
    expect(document.body.textContent).not.toMatch(/sign-in provider/);
  });
});
