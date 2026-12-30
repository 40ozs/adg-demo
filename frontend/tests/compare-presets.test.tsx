// @vitest-environment jsdom
/** The comparison prompt offers presets measured from the data clock, and none where nothing names the data's time. */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
  useLinkStatus: () => ({ pending: false }),
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
vi.mock("@/lib/api/adg", () => ({ compareInstants: vi.fn(), fetchRuntime: vi.fn() }));
// The collection notice is covered in collection-notices.test.tsx.
vi.mock("@/components/CollectionNotice", () => ({ CollectionNotice: vi.fn(() => Promise.resolve(null)) }));
vi.mock("@/lib/reporting-clock", async (original) => ({ ...(await original<typeof import("@/lib/reporting-clock")>()), fetchReportingClock: vi.fn() }));

import ComparePage from "@/app/changes/compare/page";
import { currentViewer } from "@/lib/auth/current";
import { fetchReportingClock } from "@/lib/reporting-clock";

beforeEach(() => {
  vi.mocked(currentViewer).mockResolvedValue({ status: "signed-in", session: { accessToken: "t", expiresAt: "2099-01-01T00:00:00Z", mode: "development" } } as never);
});

describe("the comparison presets", () => {
  it("count back from the data clock, never the browser's", async () => {
    vi.mocked(fetchReportingClock).mockResolvedValue({ now: new Date("2026-09-15T00:00:00Z"), reference: "15 September 2026", basis: "dataset" });
    render(await ComparePage({ searchParams: Promise.resolve({}) }));
    const hrefs = screen.getAllByRole("link", { name: /Compare the data clock/ }).map((a) => new URL(a.getAttribute("href") ?? "", "http://x"));
    expect(hrefs.map((u) => [u.searchParams.get("from"), u.searchParams.get("to")])).toEqual([
      ["2026-09-14T00:00:00.000Z", "2026-09-15T00:00:00.000Z"],
      ["2026-09-08T00:00:00.000Z", "2026-09-15T00:00:00.000Z"],
      ["2026-08-16T00:00:00.000Z", "2026-09-15T00:00:00.000Z"],
    ]);
  });

  it("are not offered when the deployment names no data time", async () => {
    vi.mocked(fetchReportingClock).mockResolvedValue({ now: new Date("2026-09-15T00:00:00Z"), reference: null, basis: "none" });
    render(await ComparePage({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByRole("link", { name: /Compare the data clock/ })).not.toBeInTheDocument();
    expect(screen.getByText(/no preset is offered/)).toBeInTheDocument();
  });
});
