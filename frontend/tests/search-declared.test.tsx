// @vitest-environment jsdom
/**
 * A search box that the API does not honour would look like a filter that found nothing. A list offers search only on a
 * route whose generated contract declares `x-ebm-query.search` (today: principals, and the global search itself); the
 * others turn it on when lane B2 adds `q`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import { AlertsList } from "@/components/lists/AlertsList";
import { FindingsList } from "@/components/lists/FindingsList";
import { PrincipalsList } from "@/components/lists/PrincipalsList";
import { AllSharesList, DirectoriesList, ServerSharesList, ServersList } from "@/components/lists/ResourceLists";
import { CampaignsList, SimulationsList } from "@/components/lists/GovernanceLists";
import { ScanRunsList } from "@/components/lists/ScanRunsList";
import { mockApi, pageOf } from "./list-support";

const contract = JSON.parse(readFileSync(resolve(process.cwd(), "../docs/contracts/v1/openapi.json"), "utf8")) as {
  paths: Record<string, { get?: { "x-ebm-query"?: { search?: unknown } } }>;
};
const declared = (path: string) => Boolean(contract.paths[path]?.get?.["x-ebm-query"]?.search);
const clock = { now: new Date("2026-09-14T10:00:00Z"), reference: "data" } as never;

const cases: [string, string, () => React.ReactElement][] = [
  ["/api/v1/principals", "users", () => <PrincipalsList kind="users" />],
  ["/api/v1/risks/findings", "findings", () => <FindingsList rules={[]} clock={clock} />],
  ["/api/v1/alerts", "alerts", () => <AlertsList clock={clock} />],
  ["/api/v1/servers", "servers", () => <ServersList />],
  ["/api/v1/servers/{server}/shares", "shares", () => <ServerSharesList serverKey="fs01" />],
  ["/api/v1/directories", "directories", () => <DirectoriesList />],
  ["/api/v1/shares", "all shares", () => <AllSharesList />],
  ["/api/v1/governance/campaigns", "campaigns", () => <CampaignsList />],
  ["/api/v1/scan-runs", "scan runs", () => <ScanRunsList />],
  ["/api/v1/simulations", "proposals", () => <SimulationsList />],
];

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  mockApi(() => ({ ...pageOf([]), simulations: [], notice: "n", filters: {}, status_counts: {} }));
});

describe("search is offered exactly where the API declares it", () => {
  it.each(cases)("%s (%s)", async (path, _name, element) => {
    render(element());
    await screen.findByRole("status").catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("searchbox") !== null).toBe(declared(path));
  });
});
