// @vitest-environment jsdom
/**
 * The alerts page, from a stubbed API to the DOM.
 *
 * An alert feed's failure mode is that it goes quiet and nobody can tell whether the estate
 * did or the pipeline did. Everything asserted here is about keeping those apart:
 *
 * * **an abandoned delivery is loud**, because it means somebody was meant to be told and
 *   was not, and it does not clear itself;
 * * **a stale queue names the command that drains it**, because a queue nobody drains grows
 *   quietly while the alerts sit in it;
 * * **an installation with no destination says so**, because such a queue only grows and no
 *   other field would explain why;
 * * **an empty feed points at the watches**, because with none configured three of the four
 *   triggers cannot fire at all;
 * * **suppressed occurrences are visible** on the alert, with their reason.
 */

import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiResult } from "@/lib/api/client";
import type {
  AlertDetailResponse,
  AlertQueueResponse,
  AlertView,
  AlertsResponse,
  WatchesResponse,
} from "@/lib/contracts";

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

const redirectTo = vi.fn((url: string) => {
  throw new Error(`redirect:${url}`);
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), redirect: (url: string) => redirectTo(url) }));

vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));

vi.mock("@/lib/api/adg", () => ({
  fetchAlerts: vi.fn(),
  fetchAlertQueue: vi.fn(),
  fetchWatches: vi.fn(),
  fetchAlert: vi.fn(),
  fetchCollectionStatus: vi.fn(),
  fetchDemoInfo: vi.fn(() => Promise.resolve({ ok: false, failure: { kind: "unreachable", status: null, message: "" } })),
  fetchRuntime: vi.fn(() => Promise.resolve({ ok: false, failure: { kind: "unavailable" } })),
}));

import * as adg from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import AlertsPage from "@/app/risks/alerts/page";
import AlertPage from "@/app/risks/alerts/[key]/page";
import { mockApi } from "./list-support";
import { userEvent } from "@testing-library/user-event";

const ok = <T,>(data: T): ApiResult<T> => ({ ok: true, data });

function viewer(capabilities: string[]) {
  return {
    status: "signed-in" as const,
    session: {
      accessToken: "token",
      expiresAt: "2099-01-01T00:00:00Z",
      mode: "development" as const,
    },
    principal: {
      subject: "ops",
      display_name: "Ops",
      email: null,
      source: "development" as const,
      development: true,
      roles: ["admin"],
      capabilities,
      inactive_roles: [],
      unrecognized_roles: [],
      expires_at: null,
    },
  };
}

function alert(overrides: Partial<AlertView> = {}): AlertView {
  return {
    alert_key: "a".repeat(64),
    trigger: "watched_resource_acl_changed",
    trigger_description: "An entry on a place you are watching moved.",
    lifecycle: "transient",
    status: "open",
    summary: "The access control list of Finance changed.",
    watch_id: "11111111-1111-1111-1111-111111111111",
    watch_label: "Finance directory",
    resource_key: "\\\\fs01\\finance",
    share_key: null,
    principal_key: null,
    first_raised_at: "2026-09-14T09:00:00Z",
    last_raised_at: "2026-09-14T09:05:00Z",
    last_notified_at: "2026-09-14T09:00:00Z",
    resolved_at: null,
    occurrence_count: 1,
    suppressed_total: 0,
    suppressed_since_notice: 0,
    payload: {},
    detail_url: "/api/v1/alerts/" + "a".repeat(64),
    ...overrides,
  };
}

function feed(items: AlertView[] = [alert()]): AlertsResponse {
  return {
    filters: {},
    items,
    status_counts: { open: items.length, resolved: 0 },
    trigger_counts: {
      watched_resource_acl_changed: items.length,
      watched_group_membership_changed: 0,
      watched_access_expanded: 0,
      critical_risk_finding_opened: 0,
    },
    page: { limit: 100, has_more: false, next_cursor: null, total: items.length },
  };
}

function queue(overrides: Partial<AlertQueueResponse> = {}): AlertQueueResponse {
  return {
    depth: { pending: 0, delivered: 3, failed: 0, abandoned: 0 },
    stale: 0,
    abandoned: 0,
    oldest_pending_at: null,
    policy: ["Alert policy version 'default'.", "  sink 'operator-log' (log): enabled"],
    ...overrides,
  };
}

function watches(overrides: Partial<WatchesResponse> = {}): WatchesResponse {
  return {
    watches: [],
    kinds: [
      {
        kind: "resource",
        triggers: ["watched_resource_acl_changed", "watched_access_expanded"],
        covers: "One directory, by its UNC path.",
      },
      {
        kind: "group",
        triggers: ["watched_group_membership_changed"],
        covers: "One security group.",
      },
    ],
    min_cooldown_seconds: 60,
    max_cooldown_seconds: 86_400,
    default_cooldown_seconds: 900,
    ...overrides,
  };
}

let api: ReturnType<typeof mockApi>;

async function renderPage(params: Record<string, string | string[]> = {}): Promise<void> {
  render(await AlertsPage({ searchParams: Promise.resolve(params) }));
}

const HEALTHY = { health: "healthy", summary: "Collection is current.", concerns: [], collectors: [] };
const OLD = {
  ...HEALTHY,
  age: { old: 2, scopes: 5, maxDays: 7, oldest: { collector: "ntfs", target: "FS01", at: "2026-03-04T02:00:00Z" } },
};

beforeEach(() => {
  vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: true, data: { runtime_mode: "production" } } as never);
  vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok(HEALTHY) as never);
  vi.mocked(currentViewer).mockResolvedValue(viewer(["alerts:read", "alerts:manage"]));
  vi.mocked(adg.fetchAlertQueue).mockResolvedValue(ok(queue()));
  vi.mocked(adg.fetchWatches).mockResolvedValue(ok(watches()));
  vi.mocked(adg.fetchAlert).mockReset();
  redirectTo.mockClear();
  window.history.replaceState(null, "", "/risks/alerts");
  api = mockApi(() => feed());
});

describe("what the page says about the pipeline", () => {
  it("leads with an abandoned delivery, because it does not clear itself", async () => {
    vi.mocked(adg.fetchAlertQueue).mockResolvedValue(
      ok(queue({ abandoned: 2, depth: { abandoned: 2 } })),
    );

    await renderPage();

    expect(screen.getByText(/2 alert\(s\) were never delivered/)).toBeInTheDocument();
    expect(screen.getByText(/meant to receive and did not/)).toBeInTheDocument();
  });

  it("names the command that drains a stale queue", async () => {
    vi.mocked(adg.fetchAlertQueue).mockResolvedValue(
      ok(queue({ stale: 7, depth: { pending: 7 } })),
    );

    await renderPage();

    expect(screen.getByText(/drain-alerts/)).toBeInTheDocument();
  });

  it("says when an installation has nowhere to deliver", async () => {
    vi.mocked(adg.fetchAlertQueue).mockResolvedValue(
      ok(queue({ policy: ["  sinks: NONE CONFIGURED -- delivered nowhere."] })),
    );

    await renderPage();

    expect(screen.getByText(/no enabled destination/)).toBeInTheDocument();
  });

  it.each([
    ["healthy", ok(HEALTHY)],
    ["old", ok(OLD)],
    ["unreadable", { ok: false, failure: { kind: "unreachable", status: null, message: "x" } }],
  ])("outside a demo, a quiet feed is never called a quiet estate: delivery only, whatever collection is (%s)", async (_name, status) => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(status as never);

    await renderPage();

    expect(screen.getByText(/That covers delivery only: a quiet feed below does not mean nothing happened\./)).toBeInTheDocument();
    expect(screen.queryByText(/quiet estate rather than a pipeline that stopped/)).not.toBeInTheDocument();
  });

  it("uses the same delivery-only wording when the mode cannot be read", async () => {
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: false, failure: { kind: "unreachable", status: null, message: "" } } as never);

    await renderPage();

    expect(screen.getByText(/covers delivery only/)).toBeInTheDocument();
  });

  it("shows the collection notice outside a demo", async () => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue(ok(OLD) as never);

    await renderPage();

    expect(screen.getByRole("heading", { name: "Collection is old" })).toBeInTheDocument();
  });

  it("says the status could not be read, rather than nothing, when the read failed", async () => {
    vi.mocked(adg.fetchCollectionStatus).mockResolvedValue({ ok: false, failure: { kind: "unreachable", status: null, message: "x" } } as never);

    await renderPage();

    expect(screen.getByRole("heading", { name: "Collection status could not be read" })).toBeInTheDocument();
  });

  it("keeps the accepted wording and shows no collection notice in a demo", async () => {
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: true, data: { runtime_mode: "demo" } } as never);
    vi.mocked(adg.fetchCollectionStatus).mockClear();

    await renderPage();

    expect(screen.getByText(/quiet estate rather than a pipeline that stopped/)).toBeInTheDocument();
    expect(screen.queryByText(/covers delivery only/)).not.toBeInTheDocument();
    expect(screen.queryByText("Part of the estate is unobserved")).not.toBeInTheDocument();
    expect(adg.fetchCollectionStatus).not.toHaveBeenCalled();
  });
});

describe("the watches", () => {
  it("says that nothing is watched, and what still fires without one", async () => {
    await renderPage();

    const panel = screen.getByLabelText("Watches");
    expect(within(panel).getByText(/No watches are configured/)).toBeInTheDocument();
    expect(within(panel).getByText(/do not need a watch/)).toBeInTheDocument();
  });

  it("offers a kind only the triggers the server says it supports", async () => {
    // A directory watch offered a membership trigger would be saved, listed, and silent
    // forever. The list is the server's; this page never holds a second copy of the rule.
    await renderPage();

    expect(screen.getByLabelText("Permissions changed")).toBeInTheDocument();
    expect(screen.getByLabelText("Access expanded")).toBeInTheDocument();
    expect(screen.queryByLabelText("Group membership changed")).not.toBeInTheDocument();
  });

  it("shows the cooldown a new watch will actually get", async () => {
    await renderPage();

    expect(screen.getByText(/Quiet for 15 minutes/)).toBeInTheDocument();
  });

  it("tells a reader who may not configure one why", async () => {
    vi.mocked(currentViewer).mockResolvedValue(viewer(["alerts:read"]));

    await renderPage();

    expect(screen.getByText(/held separately on purpose/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add watch" })).not.toBeInTheDocument();
  });
});

describe("the feed", () => {
  it("asks the server for the newest alerts first, every state", async () => {
    await renderPage();
    await screen.findAllByRole("row");

    expect(api.calls[0]?.path).toBe("/api/v1/alerts");
    expect(api.calls[0]?.params.get("sort")).toBe("-last_raised_at");
    expect(api.calls[0]?.params.get("status")).toBeNull();
  });

  it("shows a transient alert as a notice rather than as something to close", async () => {
    await renderPage();

    const row = await screen.findByRole("row", { name: /access control list of Finance/ });
    expect(within(row).getByText("Notice")).toBeInTheDocument();
  });

  it("links an alert to its own page", async () => {
    await renderPage();

    expect(await screen.findByRole("link", { name: /access control list of Finance/ })).toHaveAttribute(
      "href",
      `/risks/alerts/${"a".repeat(64)}`,
    );
  });

  it("shows how many occurrences nobody was told about", async () => {
    api = mockApi(() => feed([alert({ occurrence_count: 11, suppressed_total: 10 })]));

    await renderPage();

    expect(await screen.findByText(/10 not delivered/)).toBeInTheDocument();
  });

  it("points an empty feed at the watches rather than calling it quiet", async () => {
    api = mockApi(() => feed([]));

    await renderPage();

    expect(await screen.findByText(/three of the four triggers cannot fire at all/)).toBeInTheDocument();
  });

  it("filters by trigger on the server and keeps the choice in the address", async () => {
    await renderPage();
    await screen.findAllByRole("row");

    await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: "Trigger" }), "watched_access_expanded");

    await vi.waitFor(() => expect(api.last().params.get("trigger")).toBe("watched_access_expanded"));
    expect(window.location.hash).toContain("trigger=watched_access_expanded");
  });

  it("sorts on the server by the clicked column", async () => {
    await renderPage();
    await screen.findAllByRole("row");

    await userEvent.setup().click(within(screen.getByRole("columnheader", { name: /^Occurrences/ })).getByRole("button"));

    await vi.waitFor(() => expect(api.last().params.get("sort")).toBe("-occurrence_count"));
  });

  it("sends an old ?alert= link to the alert's own page", async () => {
    await expect(renderPage({ alert: "a".repeat(64) })).rejects.toThrow(`redirect:/risks/alerts/${"a".repeat(64)}`);
  });
});

describe("one alert's history", () => {
  const detail: AlertDetailResponse = {
    alert: alert({ occurrence_count: 2, suppressed_total: 1 }),
    events: [
      {
        event_id: "22222222-2222-2222-2222-222222222222",
        transition: "suppressed",
        suppression_reason: "within_cooldown",
        notified: false,
        folds: 2,
        summary: "The access control list of Finance changed.",
        occurred_at: "2026-09-14T09:05:00Z",
        recorded_at: "2026-09-14T09:05:00Z",
        payload_digest: "c".repeat(64),
        source_run_id: null,
        source_evaluation_id: null,
      },
    ],
    events_page: { limit: 100, has_more: false, next_cursor: null, total: 1, total_kind: "exact", truncation: null },
    deliveries: [
      {
        delivery_id: "33333333-3333-3333-3333-333333333333",
        sink_name: "operator-log",
        status: "delivered",
        attempts: 1,
        last_error: null,
        enqueued_at: "2026-09-14T09:00:00Z",
        next_attempt_at: "2026-09-14T09:00:00Z",
        delivered_at: "2026-09-14T09:00:01Z",
      },
    ],
  };
  const open = async () => render(await AlertPage({ params: Promise.resolve({ key: "a".repeat(64) }) }));

  it("shows the suppressed occurrences and why each was held", async () => {
    // Without them, "why was I not told about the other four" has no answer, and a cooldown
    // becomes indistinguishable from a pipeline that dropped them.
    vi.mocked(adg.fetchAlert).mockResolvedValue(ok(detail));
    const api = mockApi(() => detail);

    await open();

    const panel = screen.getByLabelText("Alert detail");
    expect(await within(panel).findByText("suppressed")).toBeInTheDocument();
    expect(within(panel).getByText(/quiet window/)).toBeInTheDocument();
    // The occurrences are the server's list: newest first, with an exact count.
    expect(api.calls[0]?.path).toBe(`/api/v1/alerts/${"a".repeat(64)}`);
    expect(api.calls[0]?.params.get("sort")).toBe("-occurred_at");
    expect(await within(panel).findByText("1 occurrence")).toBeInTheDocument();
  });

  it("shows where each delivery went", async () => {
    vi.mocked(adg.fetchAlert).mockResolvedValue(ok(detail));
    mockApi(() => detail);

    await open();

    expect(screen.getByText("operator-log")).toBeInTheDocument();
  });

  it("pages and sorts every occurrence on the server, never a window of the newest 100", async () => {
    const event = detail.events[0] as AlertDetailResponse["events"][number];
    vi.mocked(adg.fetchAlert).mockResolvedValue(ok(detail));
    const many = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ ...event, event_id: `e-${String(from + i)}`, summary: `Occurrence ${String(from + i)}` }));
    const api = mockApi((call) => ({
      ...detail,
      events: call.params.get("cursor") === null ? many(0, 25) : many(25, 50),
      events_page: { limit: 25, has_more: true, next_cursor: call.params.get("cursor") === null ? "c1" : null, total: 130, total_kind: "exact", truncation: null },
    }));
    const user = userEvent.setup();

    await open();
    expect(await screen.findByText("130 occurrences")).toBeInTheDocument();

    // Rows 1–25 of 130, not "the newest 100": the pager knows all of them.
    expect(screen.getByText(/Rows 1–25 of 130/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next page" }));
    await vi.waitFor(() => expect(api.last().params.get("cursor")).toBe("c1"));
    expect(api.last().params.get("sort")).toBe("-occurred_at");

    await user.click(within(screen.getByRole("columnheader", { name: /^Stands for/ })).getByRole("button"));
    await vi.waitFor(() => expect(api.last().params.get("sort")).toBe("-folds"));
    expect(api.last().params.get("cursor")).toBeNull();
  });

  it("says so, and keeps only the shell's back link (none under the banner), when the alert is not there", async () => {
    vi.mocked(adg.fetchAlert).mockResolvedValue({ ok: false, failure: { kind: "not_found", message: "no" } } as never);

    await open();

    expect(screen.getByRole("alert")).toHaveTextContent("Not found: this alert");
    expect(screen.queryByRole("link", { name: /Back to/ })).toBeNull(); // the one back link is the breadcrumb row's, top right
  });
});
