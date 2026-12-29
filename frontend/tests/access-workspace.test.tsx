// @vitest-environment jsdom
/**
 * The Access composer and its one result (owner section 15, D-ADG-13): one question, one request, three views.
 * Every verdict, path and step is the API's; the browser only chooses which reading of the one response to show.
 */
import { render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiResult } from "@/lib/api/client";
import type { CollectionStatus, RuntimeInfo } from "@/lib/contracts";
import type { AccessExplanationResponse } from "@/lib/derived";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _prefetch, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
vi.mock("@/lib/api/adg", () => ({ fetchCollectionStatus: vi.fn(), fetchCollectionCoverage: vi.fn(), fetchRuntime: vi.fn() }));
vi.mock("@/lib/api/explain", () => ({ fetchAccessExplanation: vi.fn() }));

import * as adg from "@/lib/api/adg";
import * as explain from "@/lib/api/explain";
import { currentViewer } from "@/lib/auth/current";
import AccessPage from "@/app/access/page";
import AccessExplanationPage from "@/app/access/explain/page";
import AccessInvestigationPage from "@/app/access/investigate/page";
import { metadata as accessMetadata } from "@/app/access/layout";
import { apollo, FATIMA_SID, APOLLO_PATH } from "./investigation-factories";
import { apolloCoverage } from "./coverage-factories";

const CAPTURED = JSON.parse(
  readFileSync(resolve(process.cwd(), "../docs/contracts/v1/derived/examples/access-explanation.json"), "utf-8"),
) as AccessExplanationResponse;

const VIEWER = {
  status: "signed-in" as const,
  session: { accessToken: "token", expiresAt: "2099-01-01T00:00:00Z", mode: "development" as const },
  principal: {
    subject: "ada",
    display_name: "Ada",
    email: null,
    source: "development" as const,
    development: true,
    roles: ["auditor"],
    capabilities: ["identities:read", "resources:read", "access:read"],
    inactive_roles: [],
    unrecognized_roles: [],
    expires_at: null,
  },
};
const HEALTHY: CollectionStatus = { health: "healthy", summary: "Every collector reported.", concerns: [], collectors: [] };
const DEMO = { runtime_mode: "demo", data_source: "synthetic", dataset: null } as unknown as RuntimeInfo;
const ok = <T,>(data: T): ApiResult<T> => ({ ok: true, data });
const params = (values: Record<string, string>) => Promise.resolve(values);
const ASKED = { principal: CAPTURED.subject.sid, resource: CAPTURED.resource.key };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(currentViewer).mockResolvedValue(VIEWER);
  vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok(HEALTHY));
  vi.mocked(adg.fetchRuntime).mockResolvedValue(ok(DEMO));
  vi.mocked(adg.fetchCollectionCoverage).mockResolvedValue(ok(apolloCoverage()));
  vi.mocked(explain.fetchAccessExplanation).mockResolvedValue(ok(CAPTURED));
});

describe("the one composer", () => {
  it("asks who, what and how in one form, with the host behind Advanced", async () => {
    const { container } = render(await AccessPage({ searchParams: params({}) }));

    expect(screen.getByRole("heading", { level: 1, name: "Access" })).toBeInTheDocument();
    expect(container.querySelectorAll("form[method=get]")).toHaveLength(1); // the composer; the global search box is a role=search form
    for (const legend of ["Who", "What", "How"]) expect(screen.getByText(legend, { selector: "legend" })).toBeInTheDocument();
    const advanced = screen.getByText("Advanced").closest("details") as HTMLDetailsElement;
    expect(within(advanced).getByLabelText("Host (optional)")).toBeInTheDocument();
    expect(advanced.open).toBe(false);
    expect(explain.fetchAccessExplanation).not.toHaveBeenCalled();
  });

  it("keeps what was asked, the access path and the view, and opens Advanced when a host was given", async () => {
    render(await AccessPage({ searchParams: params({ ...ASKED, host: "fs01", access_path: "local", view: "paths" }) }));

    // The pair is answered, and the form under the result is the same composer holding the same question.
    const form = screen.getByText("Ask about a different pair").closest("details") as HTMLDetailsElement;
    expect(within(form).getByLabelText("Identity")).toHaveValue(ASKED.principal);
    expect(within(form).getByLabelText("Directory")).toHaveValue(ASKED.resource);
    expect(within(form).getByLabelText("Access path")).toHaveValue("local");
    expect(within(form).getByLabelText("Host (optional)")).toHaveValue("fs01");
    expect(form.querySelector("details")?.open).toBe(true);
    expect(form.querySelector('input[name="view"]')).toHaveValue("paths");
  });
});

describe("one result, three views of one request", () => {
  it("asks the API once for the pair, whichever view is shown", async () => {
    for (const view of ["answer", "paths", "investigation"]) {
      vi.mocked(explain.fetchAccessExplanation).mockClear();
      render(await AccessPage({ searchParams: params({ ...ASKED, host: "fs01", view }) }));
      expect(explain.fetchAccessExplanation).toHaveBeenCalledTimes(1);
      expect(explain.fetchAccessExplanation).toHaveBeenCalledWith("token", {
        principal: ASKED.principal,
        resource: ASKED.resource,
        host: "fs01",
        access_path: "remote_smb",
      });
    }
  });

  it("opens on the Answer: verdict, certainty through the status dictionary, caveats and the evidence behind it", async () => {
    render(await AccessPage({ searchParams: params(ASKED) }));

    expect(screen.getByRole("link", { name: "Answer" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByText("Effective rights")).toBeInTheDocument();
    expect(screen.getByText(CAPTURED.verdict.certainty.replace("_", " "), { selector: ".eui-badge" })).toBeInTheDocument();
    expect(screen.getByText("What could make this answer wrong")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "How complete is the evidence behind this answer?" })).toBeInTheDocument();
    expect(screen.getByLabelText(/The explanation as/)).toBeInTheDocument();
    // The routes and layers are the Paths view.
    expect(screen.queryByRole("table", { name: /Select a route/ })).not.toBeInTheDocument();
    expect(adg.fetchCollectionCoverage).toHaveBeenCalledWith("token", { resource: ASKED.resource });
  });

  it("shows the routes, both layers and the removals in Paths, and reads no coverage there", async () => {
    render(await AccessPage({ searchParams: params({ ...ASKED, view: "paths" }) }));

    expect(screen.getByRole("link", { name: "Paths" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("table", { name: /Select a route/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "The share ACL" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "The NTFS ACL" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "What a removal would do" })).toBeInTheDocument();
    expect(adg.fetchCollectionCoverage).not.toHaveBeenCalled();
  });

  it("shows the investigation, numbered, with its evidence section", async () => {
    vi.mocked(explain.fetchAccessExplanation).mockResolvedValue(ok(apollo()));
    render(await AccessPage({ searchParams: params({ principal: FATIMA_SID, resource: APOLLO_PATH, view: "investigation" }) }));

    expect(screen.getByRole("link", { name: "Investigation" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/^Why does .* have access to /);
    expect(screen.getByRole("heading", { name: "6. How complete is the evidence behind this answer?" })).toBeInTheDocument();
    expect(adg.fetchRuntime).toHaveBeenCalledTimes(1);
  });

  it("links the views to each other with the same question, so switching never re-asks something else", async () => {
    render(await AccessPage({ searchParams: params({ ...ASKED, host: "fs01", access_path: "local" }) }));

    for (const [name, view] of [["Answer", "answer"], ["Paths", "paths"], ["Investigation", "investigation"]] as const) {
      const url = new URL(screen.getByRole("link", { name }).getAttribute("href") ?? "", "http://adg.test");
      expect(url.pathname).toBe("/access");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        principal: ASKED.principal,
        resource: ASKED.resource,
        host: "fs01",
        access_path: "local",
        view,
      });
    }
  });

  it("falls back to the page's own view for a view it does not know", async () => {
    render(await AccessPage({ searchParams: params({ ...ASKED, view: "everything" }) }));

    expect(screen.getByRole("link", { name: "Answer" })).toHaveAttribute("aria-current", "page");
  });
});

describe("existing links keep resolving (D-ADG-13)", () => {
  it("/access/explain opens the same workspace on the Answer, with the same request", async () => {
    render(await AccessExplanationPage({ searchParams: params(ASKED) }));

    expect(screen.getByRole("link", { name: "Answer" })).toHaveAttribute("aria-current", "page");
    expect(explain.fetchAccessExplanation).toHaveBeenCalledWith("token", expect.objectContaining(ASKED));
  });

  it("/access/investigate opens the same workspace on the Investigation, with the same request", async () => {
    vi.mocked(explain.fetchAccessExplanation).mockResolvedValue(ok(apollo()));
    render(await AccessInvestigationPage({ searchParams: params({ principal: FATIMA_SID, resource: APOLLO_PATH }) }));

    expect(screen.getByRole("link", { name: "Investigation" })).toHaveAttribute("aria-current", "page");
    expect(explain.fetchAccessExplanation).toHaveBeenCalledWith("token", expect.objectContaining({ principal: FATIMA_SID, resource: APOLLO_PATH }));
  });

  it("an explicit view in the address wins over the view the bookmarked path opens on", async () => {
    render(await AccessExplanationPage({ searchParams: params({ ...ASKED, view: "paths" }) }));

    expect(screen.getByRole("link", { name: "Paths" })).toHaveAttribute("aria-current", "page");
  });
});

describe("what a partial answer must not look like", () => {
  it("states an indeterminate answer as unknown, and offers the question again", async () => {
    const body = structuredClone(CAPTURED);
    body.verdict = { ...body.verdict, conclusive: false, certainty: "uncertain" } as typeof body.verdict;
    vi.mocked(explain.fetchAccessExplanation).mockResolvedValue(ok(body));
    render(await AccessPage({ searchParams: params(ASKED) }));

    expect(screen.getByText("Not a finding of no access")).toBeInTheDocument();
    expect(screen.getByText("uncertain", { selector: ".eui-badge" })).toBeInTheDocument();
  });

  it("does not render a verdict when the API cannot answer", async () => {
    vi.mocked(explain.fetchAccessExplanation).mockResolvedValue({
      ok: false,
      failure: { kind: "not_found", status: 404, message: "ADG holds nothing under that identifier." },
    });
    render(await AccessPage({ searchParams: params({ ...ASKED, view: "paths" }) }));

    expect(screen.queryByRole("link", { name: "Paths" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Identity")).toBeInTheDocument();
  });
});

describe("no identifier leaves the application", () => {
  it("links only to this application, from every view", async () => {
    for (const view of ["answer", "paths"]) {
      const { container, unmount } = render(await AccessPage({ searchParams: params({ ...ASKED, view }) }));
      const external = [...container.querySelectorAll("a[href]")].filter((a) => !(a.getAttribute("href") ?? "").startsWith("/"));
      expect(external.map((a) => a.getAttribute("href")), view).toEqual([]);
      unmount();
    }
  });

  it("tells the browser to send no Referer to another origin", () => {
    expect(accessMetadata.referrer).toBe("same-origin");
  });
});
