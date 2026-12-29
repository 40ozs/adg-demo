// @vitest-environment jsdom
/**
 * Page-level tests for the tables the inventory listed as having none: the Settings roles table, the Status dependency
 * table and the "Why access changed" before and after (the global search tables are in search-page.test.tsx). Each
 * renders the real page over a stubbed API and reads what a person would see; the roles and dependencies tables are the
 * shared complete-response table over a whole, uncapped response, so their sort is offered.
 */
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

describe("Status: dependencies", () => {
  it("shows each dependency's state, latency and detail", async () => {
    vi.mocked(fetchBackendStatus).mockResolvedValue({
      reachable: true,
      version: { name: "adg", version: "2.2.0", environment: "demo", runtime_mode: "demo" },
      readiness: {
        status: "not_ready",
        version: "2.2.0",
        runtime_mode: "demo",
        data_source: "synthetic",
        dependencies: [
          { name: "database", ok: true, latency_ms: 4, error: null },
          { name: "queue", ok: false, latency_ms: 250, error: "connection refused" },
        ],
      },
    } as never);
    render(await StatusPage());

    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(expect.arrayContaining(["Dependency", "State", "Latency", "Detail"]));
    const queue = within(table).getByRole("row", { name: /queue/ });
    expect(within(queue).getByText("down")).toBeInTheDocument();
    expect(within(queue).getByText("250 ms")).toBeInTheDocument();
    expect(within(queue).getByText("connection refused")).toBeInTheDocument();
    expect(within(within(table).getByRole("row", { name: /database/ })).getByText("up")).toBeInTheDocument();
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
