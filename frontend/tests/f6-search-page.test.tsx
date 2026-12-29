// @vitest-environment jsdom
/** Lane F6, R-6 and R-11: the search page's wording follows the server (substring names), and a 1-character term is not sent. */
import { render, screen } from "@testing-library/react";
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
vi.mock("@/lib/api/adg", () => ({ search: vi.fn(), fetchCollectionStatus: vi.fn() }));

import SearchPage from "@/app/search/page";
import * as adg from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";

beforeEach(() => {
  vi.mocked(adg.search).mockClear();
  vi.mocked(currentViewer).mockResolvedValue({ status: "signed-in", session: { accessToken: "t", expiresAt: "2099-01-01T00:00:00Z", mode: "development" } } as never);
});

describe("the search page (F6)", () => {
  it("R-6: the empty page does not say names match only at the start", async () => {
    render(await SearchPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText(/part of a display name/)).toBeInTheDocument();
    expect(screen.queryByText(/start of a display name/)).toBeNull();
  });

  it.each(["a", " a "])("R-11: does not send %j, and says why", async (q) => {
    render(await SearchPage({ searchParams: Promise.resolve({ q }) }));
    expect(adg.search).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent(/at least 2 characters/);
  });
});
