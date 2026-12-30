// @vitest-environment jsdom
/**
 * Page-level tests for the tables the inventory listed as having none: the Settings roles table, the Status dependency
 * table and the "Why access changed" before and after (the global search tables are in search-page.test.tsx). Each
 * renders the real page over a stubbed API and reads what a person would see; the roles and dependencies tables are the
 * shared complete-response table over a whole, uncapped response, so their sort is offered.
 */
import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
vi.mock("@/lib/api/adg", () => ({ fetchAuthConfig: vi.fn(), fetchChangeImpact: vi.fn() }));
vi.mock("@/lib/api/health", () => ({ fetchBackendStatus: vi.fn() }));

import ChangeImpactPage from "@/app/changes/impact/page";
import SettingsPage from "@/app/settings/page";
import StatusPage from "@/app/status/page";
import * as adg from "@/lib/api/adg";
import { fetchBackendStatus } from "@/lib/api/health";
import { currentViewer } from "@/lib/auth/current";
import type { AccessSideView, ChangeImpactResponse, ChangeView, RightsView } from "@/lib/contracts";

const rowNames = () => screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("rowheader", { hidden: true })[0]?.textContent ?? within(row).getAllByRole("cell")[0]?.textContent);

beforeEach(() => {
  vi.mocked(currentViewer).mockResolvedValue({
    status: "signed-in",
    session: { accessToken: "t", expiresAt: "2099-01-01T00:00:00Z", mode: "development" },
    principal: { subject: "u1", roles: ["admin"], capabilities: ["settings:read"], source: "oidc", expires_at: "2099-01-01T00:00:00Z" },
  } as never);
});

describe("Settings: roles and capabilities", () => {
  it("lists every role with its state and capabilities, and offers a sort over the whole table", async () => {
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({
      ok: true,
      data: {
        mode: "oidc",
        development: false,
        environment: "production",
        issuer: "https://login.example",
        client_id: "adg",
        authorization_endpoint: null,
        token_endpoint: null,
        scopes: ["openid"],
        development_accounts: [],
        roles: [
          { role: "viewer", active: true, capabilities: ["risks:read"] },
          { role: "admin", active: true, capabilities: ["risks:read", "settings:read"] },
          { role: "operator", active: false, capabilities: [] },
        ],
      },
    } as never);
    render(await SettingsPage());

    const headers = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(headers).toEqual(expect.arrayContaining(["Role", "State", "Capabilities"]));
    expect(rowNames()).toEqual(["viewer", "admin", "operator"]);
    expect(screen.getByText("reserved")).toBeInTheDocument();
    expect(screen.getAllByText("active")).toHaveLength(2);
    expect(screen.getByText("none")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Role/ })).toBeInTheDocument();
  });
});

describe("Settings: the Scopes row", () => {
  const api = { ok: true, data: { mode: "oidc", development: false, environment: "production", issuer: "https://login.example", client_id: "adg", authorization_endpoint: null, token_endpoint: null, scopes: ["openid", "profile"], development_accounts: [], roles: [] } } as never;
  afterEach(() => vi.unstubAllEnvs());

  it("shows the request-scope override when it is set", async () => {
    vi.stubEnv("ADG_OIDC_REQUEST_SCOPES", "openid  adg.access");
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue(api);
    render(await SettingsPage());

    expect(screen.getByText("Scopes").nextElementSibling).toHaveTextContent("openid adg.access");
  });

  it("shows the API's scopes when it is not set", async () => {
    vi.stubEnv("ADG_OIDC_REQUEST_SCOPES", "");
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue(api);
    render(await SettingsPage());

    expect(screen.getByText("Scopes").nextElementSibling).toHaveTextContent("openid profile");
  });
});

describe("Status: internal addresses", () => {
  const REACHABLE = {
    reachable: true,
    version: { name: "adg", version: "2.2.0", environment: "production", runtime_mode: "production" },
    readiness: {
      status: "not_ready",
      runtime_mode: "production",
      data_source: "collectors",
      dependencies: [{ name: "postgresql", ok: false, latency_ms: 0 }],
    },
  } as never;
  const UNREACHABLE = { reachable: false, error: "Could not reach the ADG API at http://api.internal:8000: connect ECONNREFUSED 10.0.0.5:8000" } as never;
  const config = (development: boolean) => ({ ok: true, data: { development } }) as never;
  const UNREADABLE = { ok: false, failure: { kind: "unreachable", status: null, message: "" } } as never;

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_ADG_API_URL", "https://adg.example.test");
    vi.stubEnv("ADG_INTERNAL_API_URL", "http://api.internal:8000");
  });
  afterEach(() => vi.unstubAllEnvs());

  const signedIn = (capabilities: string[]) =>
    vi.mocked(currentViewer).mockResolvedValue({ status: "signed-in", session: { accessToken: "t" }, principal: { capabilities } } as never);
  const signedOut = () => vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out", reason: "no-session" } as never);

  it("shows the addresses under development authentication, signed out", async () => {
    vi.mocked(fetchBackendStatus).mockResolvedValue(REACHABLE);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue(config(true));
    signedOut();
    render(await StatusPage());

    expect(screen.getByText(/Browser API base URL/)).toBeInTheDocument();
    expect(screen.getByText(/Server-side API base URL/)).toBeInTheDocument();
    expect(screen.getByText("The API's log has the detail.")).toBeInTheDocument();
  });

  it("shows them to an enterprise viewer who holds settings:read", async () => {
    vi.mocked(fetchBackendStatus).mockResolvedValue(REACHABLE);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue(config(false));
    signedIn(["settings:read"]);
    render(await StatusPage());

    expect(screen.getByText(/Server-side API base URL/)).toBeInTheDocument();
  });

  it.each([
    ["signed out", () => signedOut()],
    ["signed in without settings:read", () => signedIn(["risks:read"])],
  ])("hides the addresses from an enterprise viewer %s, and keeps the state and the log pointer visible", async (_name, who) => {
    vi.mocked(fetchBackendStatus).mockResolvedValue(REACHABLE);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue(config(false));
    who();
    render(await StatusPage());

    expect(screen.getByText("not_ready")).toBeInTheDocument();
    expect(screen.getByText("down")).toBeInTheDocument();
    expect(screen.getByText("The API's log has the detail.")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/api\.internal|db\.internal|example\.test|base URL/);
  });

  it("with the API unreachable (so the mode is unknown): no address on the page, the diagnosis in the server log once", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(fetchBackendStatus).mockResolvedValue(UNREACHABLE);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue(UNREADABLE);
    vi.mocked(currentViewer).mockResolvedValue({ status: "unavailable", failure: { kind: "unreachable", status: null, message: "" } } as never);
    render(await StatusPage());

    expect(screen.getByText("Backend unreachable")).toBeInTheDocument();
    expect(screen.getByText(/The ADG API did not respond\. The web server's log has the address it tried and the error\./)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/api\.internal|10\.0\.0\.5|example\.test|stack-up|base URL/);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toEqual({
      event: "adg.status.api_unreachable",
      error: "Could not reach the ADG API at http://api.internal:8000: connect ECONNREFUSED 10.0.0.5:8000",
    });
    log.mockRestore();
  });
});

describe("Status: dependencies", () => {
  it("shows each dependency's state, latency and detail", async () => {
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: { development: true } } as never);
    vi.mocked(fetchBackendStatus).mockResolvedValue({
      reachable: true,
      version: { name: "adg", version: "2.2.0", environment: "demo", runtime_mode: "demo" },
      readiness: {
        status: "not_ready",
        runtime_mode: "demo",
        data_source: "synthetic",
        dependencies: [
          { name: "database", ok: true, latency_ms: 4 },
          { name: "queue", ok: false, latency_ms: 250 },
        ],
      },
    } as never);
    render(await StatusPage());

    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(expect.arrayContaining(["Dependency", "State", "Latency", "Detail"]));
    const queue = within(table).getByRole("row", { name: /queue/ });
    expect(within(queue).getByText("down")).toBeInTheDocument();
    expect(within(queue).getByText("250 ms")).toBeInTheDocument();
    expect(within(queue).getByText("The API's log has the detail.")).toBeInTheDocument();
    const database = within(table).getByRole("row", { name: /database/ });
    expect(within(database).getByText("up")).toBeInTheDocument();
    expect(within(database).getByText("—")).toBeInTheDocument();
  });

  it("never shows raw failure text, even one that slipped into the body, to a signed-out enterprise visitor", async () => {
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: { development: false } } as never);
    vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out", reason: "no-session" } as never);
    vi.mocked(fetchBackendStatus).mockResolvedValue({
      reachable: true,
      version: { name: "adg", version: "2.2.0", environment: "production", runtime_mode: "production" },
      readiness: {
        status: "not_ready",
        runtime_mode: "production",
        data_source: "collectors",
        dependencies: [{ name: "database", ok: false, latency_ms: 4, error: "failed to resolve host 'sql.corp.internal'" }],
      },
    } as never);
    render(await StatusPage());

    expect(screen.getByText("down")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/sql\.corp\.internal/);
  });
});

const rights = (mask: string, label: string): RightsView => ({ mask, value: 0, layer: "ntfs", label, primary: label, categories: [], is_exact: true, extra_rights: [], escalation_rights: [], unrecognized_bits: null, indeterminate: false });
const side = (outcome: AccessSideView["outcome"], mask: string, label: string): AccessSideView => ({
  at: "2026-09-14T09:00:00Z",
  access: outcome === "granted",
  outcome,
  conclusive: outcome !== "indeterminate",
  rights: rights(mask, label),
  certainty: outcome === "indeterminate" ? "uncertain" : "certain",
  reason: outcome === "granted" ? "an Allow entry" : "no entry",
});

describe("Why access changed: a kind from the address", () => {
  it.each(["constructor", "toString", "__proto__"])("is shown as written when it is an inherited property name (%s)", async (kind) => {
    vi.mocked(adg.fetchChangeImpact).mockResolvedValue({ ok: false, failure: { kind: "invalid_request", status: 422, message: "Unknown kind." } } as never);

    render(await ChangeImpactPage({ searchParams: Promise.resolve({ kind, key: "k", at: "2026-09-14T09:00:00Z" }) }));

    expect(screen.getByText(new RegExp(`^${kind} ·`))).toBeInTheDocument();
  });
});

describe("Why access changed: before and after", () => {
  it("names the answer, the rights and the certainty on each side, and says when the edit and the access disagree", async () => {
    vi.mocked(adg.fetchChangeImpact).mockResolvedValue({
      ok: true,
      data: {
        change: { kind: "ntfs_ace", key: "k", action: "added", significance: "security", direction: "broadened", severity: "high", reasons: [], rule_ids: [], at: "2026-09-14T09:00:00Z", window: null, reconstructed: false, subject: { container_kind: null, container_key: null, related_kind: null, related_key: null }, before: null, after: { present: true, valid_from: "2026-09-14T09:00:00Z", last_seen_at: "2026-09-14T09:00:00Z", valid_to: null, origin: "observed", opened_by_run_id: "r", last_seen_run_id: "r", state: {} }, deltas: [], edit: null } satisfies ChangeView,
        at_before: "2026-09-13T00:00:00Z",
        at_after: "2026-09-14T09:00:00Z",
        verdict: "resolved",
        explanation: "Access was resolved either side of the change.",
        membership: null,
        access: {
          subject_key: "S-1-5-21-1-2-3-1104",
          resource_key: "\\\\fs01\\finance",
          access_path: "remote_smb",
          before: side("no_grant", "0x0", "none"),
          after: side("granted", "0x1200a9", "Read"),
          gained: rights("0x1200a9", "Read"),
          lost: rights("0x0", "none"),
          direction: "neutral",
          certainty: "certain",
          conclusive: true,
        },
      } satisfies ChangeImpactResponse,
    } as never);
    render(await ChangeImpactPage({ searchParams: Promise.resolve({ kind: "ntfs_ace", key: "k", at: "2026-09-14T09:00:00Z" }) }));

    const section = within(screen.getByRole("heading", { name: "Effective access" }).closest("section") as HTMLElement).getByRole("region", { name: "Before and after" });
    const answer = within(section).getByRole("group", { name: "Answer" });
    expect(within(answer).getByText("no_grant")).toBeInTheDocument();
    expect(within(answer).getByText("granted")).toBeInTheDocument();
    expect(within(within(section).getByRole("group", { name: "Rights" })).getByText("0x1200a9")).toBeInTheDocument();
    const certainty = within(section).getByRole("group", { name: "Certainty" });
    expect(certainty).toHaveTextContent("certain");
    // The edit broadened, access did not: the page says that is the answer, not a contradiction.
    expect(screen.getByText(/These disagree, and that is the answer/)).toBeInTheDocument();
  });
});
