/**
 * The one data clock (priority 8): a demo's declared time, else the API's response time, else nothing; and every
 * relative age names its basis. Nothing here reads the real clock: each test passes the instants it means.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { ApiResult } from "@/lib/api/client";
import type { RuntimeInfo } from "@/lib/contracts";
import type { EbmRuntimeInfo } from "@/lib/ebm-contracts.generated";

vi.mock("@/lib/api/adg", () => ({ fetchDemoInfo: vi.fn() }));

import * as adg from "@/lib/api/adg";
import { dataClockText, formatDataTime, formatDate, relativeAge, reportingClock } from "@/lib/clock";
import { fetchReportingClock } from "@/lib/reporting-clock";

const FALLBACK = new Date("2030-01-01T00:00:00Z");
const ok = <T,>(data: T, date?: string): ApiResult<T> => ({ ok: true, data, ...(date ? { date } : {}) });
const info = (as_of: string | null, date?: string) =>
  ok({ dataset: { clock: { anchor: "2026-10-01T00:00:00Z", as_of } } } as unknown as EbmRuntimeInfo, date);

describe("which clock", () => {
  it("prefers the dataset's declared clock over the response time", () => {
    const clock = reportingClock(info("2026-10-01T12:00:00Z"), FALLBACK, "Wed, 30 Dec 2026 12:00:00 GMT");
    expect(clock.basis).toBe("dataset");
    expect(clock.now.toISOString()).toBe("2026-10-01T12:00:00.000Z");
    expect(clock.reference).toBe("1 October 2026 at 12:00 UTC");
  });

  it("uses the API's response time when no dataset clock is declared", () => {
    const clock = reportingClock(null, FALLBACK, "Wed, 30 Dec 2026 12:00:00 GMT");
    expect(clock).toEqual({ now: new Date("2026-12-30T12:00:00Z"), reference: null, basis: "server" });
  });

  it.each([undefined, null, "", "not a date"])("names nothing when the response time is %j", (date) => {
    const clock = reportingClock(null, FALLBACK, date);
    expect(clock.basis).toBe("none");
    expect(clock.now).toBe(FALLBACK);
    expect(dataClockText(clock)).toBeNull();
  });

  it("reads a production answer's Date header and makes no demo read", async () => {
    const mode: RuntimeInfo = { runtime_mode: "production", data_source: "collectors", synthetic: false, dataset: null, notice: null };
    const clock = await fetchReportingClock(Promise.resolve(ok(mode, "Wed, 30 Dec 2026 12:00:00 GMT")), FALLBACK);
    expect(clock.basis).toBe("server");
    expect(clock.now.toISOString()).toBe("2026-12-30T12:00:00.000Z");
    expect(adg.fetchDemoInfo).not.toHaveBeenCalled();
  });

  it("in a demo without a declared clock falls back to the response time of the demo document", async () => {
    vi.mocked(adg.fetchDemoInfo).mockResolvedValue(info(null, "Wed, 30 Dec 2026 13:00:00 GMT"));
    const mode = { runtime_mode: "demo" } as RuntimeInfo;
    // anchor is declared, so the dataset wins; with no dataset at all the response time does.
    expect((await fetchReportingClock(Promise.resolve(ok(mode)), FALLBACK)).basis).toBe("dataset");
    vi.mocked(adg.fetchDemoInfo).mockResolvedValue(ok({ dataset: null } as unknown as EbmRuntimeInfo, "Wed, 30 Dec 2026 13:00:00 GMT"));
    const clock = await fetchReportingClock(Promise.resolve(ok(mode)), FALLBACK);
    expect(clock).toMatchObject({ basis: "server" });
    expect(clock.now.toISOString()).toBe("2026-12-30T13:00:00.000Z");
  });
});

describe("what the header says", () => {
  it("states the dataset clock in UTC, and the response time as such", () => {
    expect(dataClockText(reportingClock(info("2026-10-01T12:00:00Z"), FALLBACK))).toBe("Data as of 2026-10-01 12:00 UTC");
    expect(dataClockText(reportingClock(null, FALLBACK, "Wed, 30 Dec 2026 12:00:00 GMT"))).toBe("API time 2026-12-30 12:00 UTC");
  });

  it("formats dates and instants as YYYY-MM-DD and YYYY-MM-DD HH:mm UTC, and leaves other text alone", () => {
    expect(formatDate("2026-09-30T23:59:59Z")).toBe("2026-09-30");
    expect(formatDataTime("2026-09-30T23:59:59Z")).toBe("2026-09-30 23:59 UTC");
    expect(formatDate("never")).toBe("never");
  });
});

describe("relative ages name their basis", () => {
  const dataset = reportingClock(info("2026-10-01T12:00:00Z"), FALLBACK);
  const server = reportingClock(null, FALLBACK, "Thu, 01 Oct 2026 12:00:00 GMT");

  it("words days before the data clock", () => {
    expect(relativeAge("2026-09-19T12:00:00Z", dataset)).toBe("12 days before the data clock");
    expect(relativeAge("2026-09-30T12:00:00Z", dataset)).toBe("1 day before the data clock");
    expect(relativeAge("2026-10-01T01:00:00Z", dataset)).toBe("the same day as the data clock");
    expect(relativeAge("2026-09-19T12:00:00Z", server)).toBe("12 days before the API's response time");
  });

  it("words hours when asked, and nothing under an hour as an age", () => {
    expect(relativeAge("2026-10-01T08:00:00Z", dataset, "hours")).toBe("4 hours before the data clock");
    expect(relativeAge("2026-10-01T11:30:00Z", dataset, "hours")).toBe("less than an hour before the data clock");
  });

  it("never goes negative for a time after the clock, and is null for no clock or no instant", () => {
    expect(relativeAge("2026-12-01T00:00:00Z", dataset)).toBe("the same day as the data clock");
    expect(relativeAge("2026-09-19T12:00:00Z", reportingClock(null, FALLBACK))).toBeNull();
    expect(relativeAge(null, dataset)).toBeNull();
    expect(relativeAge("never", dataset)).toBeNull();
  });
});

describe("no page words an age from the browser's or the web server's clock", () => {
  // `new Date()` and `Date.now()` are legitimate for sessions, the recently-viewed list, and as the fallback instant
  // a query window needs when nothing names the data's time. Anywhere else they are a relative-age path.
  const ALLOWED = new Set([
    "app/page.tsx",
    "app/changes/page.tsx",
    "app/changes/compare/page.tsx",
    "app/collectors/page.tsx",
    "app/risks/page.tsx",
    "app/risks/alerts/page.tsx",
    "app/risks/alerts/[key]/page.tsx",
    "app/risks/finding/[key]/page.tsx",
    "components/AppShell.tsx",
    "lib/auth/oidc.ts",
    "lib/auth/session.ts",
    "lib/recent.ts",
  ]);
  const ROOT = path.resolve(__dirname, "..");
  const sources = (dir: string): string[] =>
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(rel);
      return /\.(ts|tsx)$/.test(entry.name) ? [rel] : [];
    });

  it("uses the real clock only where it is allowed", () => {
    const offenders = ["app", "components", "lib"]
      .flatMap(sources)
      .filter((file) => !ALLOWED.has(file))
      .filter((file) => /new Date\(\)|Date\.now\(\)/.test(fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")));
    expect(offenders).toEqual([]);
  });
});
