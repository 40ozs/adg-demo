// @vitest-environment jsdom
/**
 * Return navigation (D-ADG-12): walk list -> detail -> back and assert that the reader finds the list as they left it:
 * filters, search, sort, page, column configuration and scroll position. The mechanism is the shell's, run for real:
 * the list keeps its state in the address fragment, `ListStateMemory` remembers it when a link is followed away, the
 * breadcrumb to the list carries it, the table keeps its columns in browser storage, and the list restores its scroll
 * under its own address. Only the Next router is stood in for (a click pushes the address and re-renders).
 */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useReducer, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname, useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _prefetch, ...rest }: { children: ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
vi.mock("@/lib/api/adg", () => ({ fetchCollectionStatus: vi.fn(), fetchCollectionCoverage: vi.fn(), fetchRuntime: vi.fn() }));
vi.mock("@/lib/api/explain", () => ({ fetchAccessExplanation: vi.fn() }));

import { CrumbLeaf, ListStateMemory, RouteBreadcrumbs } from "@/components/Breadcrumbs";
import { FindingsList } from "@/components/lists/FindingsList";
import { PrincipalsList } from "@/components/lists/PrincipalsList";
import { SortableTable } from "@/components/SortableTable";
import AccessExplanationPage from "@/app/access/explain/page";
import AccessPage from "@/app/access/page";
import * as adg from "@/lib/api/adg";
import * as explain from "@/lib/api/explain";
import type { ApiResult } from "@/lib/api/client";
import { currentViewer } from "@/lib/auth/current";
import type { ReportingClock } from "@/lib/clock";
import type { FindingSummaryView, ListedPrincipalView } from "@/lib/contracts";
import type { AccessExplanationResponse } from "@/lib/derived";
import { apolloCoverage } from "./coverage-factories";
import { apollo, APOLLO_PATH, FATIMA_SID } from "./investigation-factories";
import { mockApi, pageOf } from "./list-support";

const CLOCK: ReportingClock = { now: new Date("2026-09-15T00:00:00Z"), reference: null, basis: "dataset" };

/** The Next client router, reduced to what a walk needs: a click on a link pushes the address and re-renders. */
function Router({ routes }: { routes: (path: string) => ReactNode }) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // The browser's Back and Forward re-render the page for the address they restore.
  useEffect(() => {
    window.addEventListener("popstate", rerender);
    return () => {
      window.removeEventListener("popstate", rerender);
    };
  }, []);
  return (
    <div
      onClick={(event) => {
        const href = (event.target as Element).closest("a[href]")?.getAttribute("href");
        if (href === null || href === undefined || !href.startsWith("/")) return;
        event.preventDefault();
        window.history.pushState(null, "", href);
        rerender();
      }}
    >
      <ListStateMemory />
      <RouteBreadcrumbs />
      {routes(window.location.pathname)}
    </div>
  );
}

const here = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
const rows = () => screen.getAllByRole("row").slice(1);
const scrollTo = vi.fn();
/** A toolbar select by its name (a header button can carry the same words as its label). */
const select = (name: string) => document.querySelector(`select[name="${name}"]`) as HTMLSelectElement;

function scrollPageTo(y: number) {
  Object.defineProperty(window, "scrollY", { value: y, configurable: true });
  window.dispatchEvent(new Event("scroll"));
}

beforeEach(() => {
  sessionStorage.clear();
  scrollTo.mockClear();
  window.scrollTo = scrollTo;
  Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
});

/* ------------------------------------------------------------------ a server-sorted list: findings */

const finding = (i: number): FindingSummaryView =>
  ({
    key: i.toString(16).padStart(64, "0"),
    rule_id: i % 2 === 0 ? "everyone_has_access" : "stale_account",
    title: `Finding ${String(i).padStart(2, "0")}`,
    status: "open",
    severity: i % 3 === 0 ? "high" : "critical",
    confidence: "confirmed",
    band: "full_control",
    qualifiers: [],
    subject: { resource_key: `\\\\fs01\\share${String(i)}`, share_key: null, principal_key: null, discriminator: null, kind: "resource" },
    detail: {},
    first_detected_at: "2026-09-01T00:00:00Z",
    detected_at: "2026-09-01T00:00:00Z",
    last_evaluated_at: "2026-09-14T00:00:00Z",
    resolved_at: null,
    occurrence_count: 1,
    evidence_count: 2,
    evidence_digest: "b".repeat(64),
    detail_url: "",
  }) as unknown as FindingSummaryView;
const FINDINGS = Array.from({ length: 80 }, (_, i) => finding(i));

/** A server over FINDINGS: filters on `severity`, honours `sort=title|-title`, cursors are offsets. */
function findingsServer() {
  return mockApi((call) => {
    let items = FINDINGS.filter((f) => call.params.get("severity") === null || f.severity === call.params.get("severity"));
    if (call.params.get("sort") === "-title") items = [...items].reverse();
    const at = Number(call.params.get("cursor") ?? 0);
    const limit = Number(call.params.get("limit") ?? 25);
    const response = pageOf(items.slice(at, at + limit), { total: items.length, next_cursor: at + limit < items.length ? String(at + limit) : null });
    return { ...response, filters: { status: ["open"] }, status_counts: { open: items.length, resolved: 0 }, coverage: null, configuration: null };
  });
}

describe("a server-sorted list: findings -> a finding -> back", () => {
  it("returns with its filter, sort, page, columns and scroll position", async () => {
    const api = findingsServer();
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/risks");
    const routes = (path: string) =>
      path === "/risks" ? <FindingsList rules={[]} clock={CLOCK} /> : <p>The finding itself</p>;
    render(<Router routes={routes} />);
    await screen.findByRole("row", { name: /Finding 00/ });

    // Filter, sort (the server's order), page 2, an optional column, and a scroll position.
    await user.selectOptions(select("severity"), "critical");
    await user.selectOptions(select("sort"), "-title");
    await user.click(await screen.findByRole("button", { name: "Next page" }));
    await waitFor(() => expect(screen.getByText(/Rows 26–/)).toBeInTheDocument());
    await user.click(screen.getByText("Columns"));
    await user.click(screen.getByRole("checkbox", { name: /Rule/ }));
    expect(screen.getByRole("columnheader", { name: /^Rule/ })).toBeInTheDocument();
    const left = here();
    expect(left).toMatch(/^\/risks#/);
    const firstTitle = within(rows()[0] as HTMLElement).getAllByRole("link")[0]?.textContent;
    scrollPageTo(480);
    await waitFor(() => expect(sessionStorage.getItem(`ebm.adg.scroll.${left.replace(/^(\/risks)/, "$1")}`)).toBe("480"));

    // Follow a row to its own page: the shell remembers the list's state; the trail names the way back.
    await user.click(within(rows()[0] as HTMLElement).getAllByRole("link")[0] as HTMLElement);
    expect(window.location.pathname).toBe(`/risks/finding/${FINDINGS.find((f) => f.title === firstTitle)?.key ?? ""}`);
    const back = screen.getByRole("link", { name: "Findings" });
    expect(back).toHaveAttribute("href", `/risks${new URL(`http://x${left}`).hash}`);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();

    // Back to the list through the crumb: the same view, as the reader left it.
    scrollTo.mockClear();
    api.calls.length = 0;
    await user.click(back);
    await screen.findByRole("table");
    await waitFor(() => expect(screen.getByText(/Rows 26–/)).toBeInTheDocument());
    expect(here()).toBe(left);
    expect(select("severity")).toHaveValue("critical");
    expect(select("sort")).toHaveValue("-title");
    expect(screen.getByRole("columnheader", { name: /^Rule/ })).toBeInTheDocument();
    expect(within(rows()[0] as HTMLElement).getAllByRole("link")[0]?.textContent).toBe(firstTitle);
    const asked = api.calls.at(-1);
    expect(asked?.params.get("severity")).toBe("critical");
    expect(asked?.params.get("sort")).toBe("-title");
    expect(asked?.params.get("cursor")).not.toBeNull();
    await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 480));
  });

  it("returns with a per-list search combined with the filter, the sort and the page", async () => {
    // q is matched as a substring by the server together with the severity filter; the list keeps all four in the address.
    const api = mockApi((call) => {
      const q = (call.params.get("q") ?? "").toLowerCase();
      let items = FINDINGS.filter((f) => (call.params.get("severity") === null || f.severity === call.params.get("severity")) && (q === "" || f.title.toLowerCase().includes(q)));
      if (call.params.get("sort") === "-title") items = [...items].reverse();
      const at = Number(call.params.get("cursor") ?? 0);
      const limit = Number(call.params.get("limit") ?? 25);
      return { ...pageOf(items.slice(at, at + limit), { total: items.length, next_cursor: at + limit < items.length ? String(at + limit) : null }), filters: { status: ["open"] }, status_counts: { open: items.length, resolved: 0 }, coverage: null, configuration: null };
    });
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/risks");
    render(<Router routes={(path) => (path === "/risks" ? <FindingsList rules={[]} clock={CLOCK} /> : <p>The finding itself</p>)} />);
    await screen.findByRole("row", { name: /Finding 00/ });

    await user.selectOptions(select("severity"), "critical");
    await user.selectOptions(select("sort"), "-title");
    await user.type(screen.getByRole("searchbox"), "finding{Enter}");
    await user.click(await screen.findByRole("button", { name: "Next page" }));
    await waitFor(() => expect(screen.getByText(/Rows 26–/)).toBeInTheDocument());
    const left = here();
    expect(left).toMatch(/q=finding/);

    await user.click(within(rows()[0] as HTMLElement).getAllByRole("link")[0] as HTMLElement);
    const back = screen.getByRole("link", { name: "Findings" });
    api.calls.length = 0;
    await user.click(back);
    await screen.findByRole("table");
    await waitFor(() => expect(screen.getByText(/Rows 26–/)).toBeInTheDocument());
    expect(here()).toBe(left);
    expect(screen.getByRole("searchbox")).toHaveValue("finding");
    const asked = api.calls.at(-1);
    expect([asked?.params.get("q"), asked?.params.get("severity"), asked?.params.get("sort")]).toEqual(["finding", "critical", "-title"]);
    expect(asked?.params.get("cursor")).not.toBeNull();
  });

  it("returns with the search the reader typed (a list the API lets you search)", async () => {
    const people: ListedPrincipalView[] = Array.from({ length: 5 }, (_, i) => ({
      key: `S-1-5-21-1-${String(1000 + i)}`,
      sid: `S-1-5-21-1-${String(1000 + i)}`,
      display_name: `Alice ${String(i)}`,
      sam_account_name: `alice${String(i)}`,
      kind: "user",
      enabled: true,
      direct_group_count: 1,
    })) as unknown as ListedPrincipalView[];
    const api = mockApi((call) => pageOf(people.filter((p) => (call.params.get("q") ?? "") === "" || (p.display_name ?? "").toLowerCase().startsWith((call.params.get("q") ?? "").toLowerCase()))));
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/identities/users");
    render(
      <Router
        routes={(path) =>
          path === "/identities/users" ? (
            <PrincipalsList kind="users" />
          ) : (
            <CrumbLeaf label="Alice 3" within={{ label: "Users", href: "/identities/users" }} />
          )
        }
      />,
    );
    await screen.findByRole("row", { name: /Alice 0/ });

    await user.type(screen.getByRole("searchbox"), "alice 3{Enter}");
    await waitFor(() => expect(rows()).toHaveLength(1));
    const left = here();
    expect(left).toContain("q=alice");

    await user.click(within(rows()[0] as HTMLElement).getAllByRole("link")[0] as HTMLElement);
    expect(window.location.pathname).toMatch(/^\/identities\/principal\//);

    // The identity's trail returns to the Users list (not the Identities hub), as the reader left it.
    expect(screen.getByText("Alice 3", { selector: "[aria-current=page]" })).toBeInTheDocument();
    const back = screen.getByRole("link", { name: "Users" });
    expect(back).toHaveAttribute("href", `/identities/users${new URL(`http://x${left}`).hash}`);
    api.calls.length = 0;
    await user.click(back);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(here()).toBe(left);
    expect(within(rows()[0] as HTMLElement).getAllByRole("link")[0]).toHaveTextContent("Alice 3");
    expect(screen.getByRole("searchbox")).toHaveValue("alice 3");
    expect(api.calls.at(-1)?.params.get("q")).toBe("alice 3");

    // The browser's Back does the same: the search is in the address.
    await user.click(within(rows()[0] as HTMLElement).getAllByRole("link")[0] as HTMLElement);
    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(here()).toBe(left));
    await waitFor(() => expect(screen.getByRole("searchbox")).toHaveValue("alice 3"));
  });
});

/* ------------------------------------------------------------- a complete-response list: browser sort */

describe("a complete-response list -> a detail page -> back", () => {
  const SCOPES = [
    { key: "fs01", name: "FS01 ntfs", rank: 2 },
    { key: "fs02", name: "FS02 ntfs", rank: 1 },
    { key: "fs03", name: "FS03 smb", rank: 3 },
  ];
  const List = () => (
    <SortableTable
      id="collector-coverage"
      ownsPage
      caption="Collection scopes"
      columns={[{ label: "Scope" }, { label: "Completeness", type: "number" }, { label: "Delivered", type: "number" }]}
      rows={SCOPES.map((s) => ({
        key: s.key,
        sort: [s.name, s.rank, s.rank * 10],
        cells: [<a key="l" href={`/resources/server?key=${s.key}`}>{s.name}</a>, s.rank, s.rank * 10],
      }))}
    />
  );
  const names = () => rows().map((row) => within(row).getAllByRole("link")[0]?.textContent);

  it("returns with its sort, column choices and scroll position", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/collectors");
    render(<Router routes={(path) => (path === "/collectors" ? <List /> : <p>The server itself</p>)} />);
    expect(names()).toEqual(["FS01 ntfs", "FS02 ntfs", "FS03 smb"]);

    // Sort the whole set (descending by completeness), hide a column, scroll.
    await user.selectOptions(select("sort"), "-completeness");
    expect(names()).toEqual(["FS03 smb", "FS01 ntfs", "FS02 ntfs"]);
    await user.click(screen.getByText("Columns"));
    await user.click(screen.getByRole("checkbox", { name: /Delivered/ }));
    expect(screen.queryByRole("columnheader", { name: /^Delivered/ })).not.toBeInTheDocument();
    const left = here();
    expect(left).toBe("/collectors#collector-coverage.sort=-completeness");
    scrollPageTo(300);
    await waitFor(() => expect(sessionStorage.getItem(`ebm.adg.scroll.${left}`)).toBe("300"));

    // Follow a scope away, then the browser's Back.
    await user.click(screen.getByRole("link", { name: "FS03 smb" }));
    expect(window.location.pathname).toBe("/resources/server");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    scrollTo.mockClear();
    act(() => {
      window.history.back();
    });
    await screen.findByRole("table");
    expect(here()).toBe(left);
    expect(names()).toEqual(["FS03 smb", "FS01 ntfs", "FS02 ntfs"]);
    expect(select("sort")).toHaveValue("-completeness");
    expect(screen.queryByRole("columnheader", { name: /^Delivered/ })).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /^Completeness/ })).toBeInTheDocument();
    await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 300));
  });
});

/* -------------------------------------------------------------------------------- the Access composer */

describe("the Access composer", () => {
  const VIEWER = {
    status: "signed-in" as const,
    session: { accessToken: "token", expiresAt: "2099-01-01T00:00:00Z", mode: "development" as const },
    principal: { subject: "ada", display_name: "Ada", email: null, source: "development" as const, development: true, roles: ["auditor"], capabilities: ["access:read"], inactive_roles: [], unrecognized_roles: [], expires_at: null },
  };
  const ok = <T,>(data: T): ApiResult<T> => ({ ok: true, data });
  const QUESTION = { principal: FATIMA_SID, resource: APOLLO_PATH, host: "fs01", access_path: "local" };
  const fromAddress = () => Promise.resolve(Object.fromEntries(new URLSearchParams(window.location.search)));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(currentViewer).mockResolvedValue(VIEWER);
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok({ health: "healthy", summary: "", concerns: [], collectors: [] }));
    vi.mocked(adg.fetchCollectionCoverage).mockResolvedValue(ok(apolloCoverage()));
    vi.mocked(explain.fetchAccessExplanation).mockResolvedValue(ok(apollo() as AccessExplanationResponse));
  });

  it("returns from the explain address to the composer with the same question and view", async () => {
    const query = new URLSearchParams(QUESTION).toString();
    window.history.replaceState(null, "", `/access/explain?${query}`);
    const explained = await AccessExplanationPage({ searchParams: fromAddress() });
    const view = render(<Router routes={(path) => (path === "/access/explain" ? explained : <p>Composer</p>)} />);

    // The crumb names the way back and carries the question, with the view the address opened on made explicit.
    const crumb = screen.getByRole("link", { name: "Access" });
    expect(crumb.getAttribute("href")).toBe(`/access?${query}&view=answer`);
    view.unmount();

    // Follow it: the composer is the same question on the same view, and asks the API for the same pair.
    window.history.replaceState(null, "", crumb.getAttribute("href") ?? "");
    vi.mocked(explain.fetchAccessExplanation).mockClear();
    render(await AccessPage({ searchParams: fromAddress() }));
    expect(screen.getByRole("link", { name: "Answer" })).toHaveAttribute("aria-current", "page");
    const form = screen.getByText("Ask about a different pair").closest("details") as HTMLElement;
    expect(within(form).getByLabelText("Identity")).toHaveValue(FATIMA_SID);
    expect(within(form).getByLabelText("Directory")).toHaveValue(APOLLO_PATH);
    expect(within(form).getByLabelText("Access path")).toHaveValue("local");
    expect(within(form).getByLabelText("Host (optional)")).toHaveValue("fs01");
    expect(explain.fetchAccessExplanation).toHaveBeenCalledWith("token", { principal: FATIMA_SID, resource: APOLLO_PATH, host: "fs01", access_path: "local" });
  });

  it("returns from a detail page with its inputs and view: they are in the address", async () => {
    const user = userEvent.setup();
    const left = `/access?${new URLSearchParams({ ...QUESTION, view: "paths" }).toString()}`;
    window.history.replaceState(null, "", left);
    const paths = await AccessPage({ searchParams: fromAddress() });
    const view = render(<Router routes={(path) => (path === "/access" ? paths : <p>The identity</p>)} />);

    // A principal in the route table opens the identity; the question and the view are the address's, not the page's.
    await user.click(screen.getAllByRole("link").find((a) => a.getAttribute("href")?.startsWith("/identities/")) as HTMLElement);
    expect(window.location.pathname).toMatch(/^\/identities\/principal\//);
    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(here()).toBe(left));
    view.unmount();

    vi.mocked(explain.fetchAccessExplanation).mockClear();
    render(await AccessPage({ searchParams: fromAddress() }));
    expect(screen.getByRole("link", { name: "Paths" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("table", { name: /Select a route/ })).toBeInTheDocument();
    expect(screen.getByLabelText("Host (optional)")).toHaveValue("fs01");
    expect(explain.fetchAccessExplanation).toHaveBeenCalledTimes(1);
  });
});
