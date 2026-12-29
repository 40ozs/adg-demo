import type { ApiResult } from "@/lib/api/client";
import type { EbmRuntimeInfo } from "@/lib/ebm-contracts.generated";

/**
 * The one data clock (priority 8; D-ADG-15): what "now" means for the data on screen.
 *
 * In order of preference:
 * 1. a demo's declared clock, `dataset.clock` of `GET /api/v1/demo/info` (C3, copied from the vendored
 *    manifest): the frozen synthetic dataset stops there, so a window that ends today drifts off the data and,
 *    once the data is older than the window, reads as empty. `basis: "dataset"`;
 * 2. otherwise the API's own response time (the `Date` header of its answer): the clock a live deployment can
 *    name, and the one the data is read at. `basis: "server"`;
 * 3. otherwise nothing names the data's time. `basis: "none"`: `now` is only the caller's fallback instant for a
 *    query window, and no page may word an age from it. Absolute timestamps only.
 *
 * Every relative age on a page is worded through {@link relativeAge}, which names its basis ("12 days before the
 * data clock"), so a reader always knows what "ago" is measured from. The browser's and the web server's own
 * clocks are never a basis. Sessions and every other security clock never read this.
 */
/*
 * The pure half of the data clock, free of server-only imports so client lists can word ages too.
 * `lib/reporting-clock.ts` adds the one server read (`fetchReportingClock`) and re-exports this.
 */
export type ClockBasis = "dataset" | "server" | "none";

export interface ReportingClock {
  /** The instant default windows end at, and relative ages are measured from (when `basis` is not "none"). */
  now: Date;
  /** The declared synthetic reference time, worded for the page; null unless the basis is the dataset. */
  reference: string | null;
  basis: ClockBasis;
}

// No ISO date: the Overview gate refuses a yyyy-mm-dd in Recent changes (it would read as a change time).
const WORDED = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "long",
  timeStyle: "short",
  timeZone: "UTC",
});

/** `2026-10-01` from an ISO instant, or the input when it is not one. */
export function formatDate(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toISOString().slice(0, 10);
}

/** `2026-10-01 12:00 UTC` from an ISO instant, or the input when it is not one. */
export function formatDataTime(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : `${parsed.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const valid = (value: string | null | undefined): Date | null => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * The clock the documents declare: a C3 document's, else the API's response time (`serverDate`), else none.
 * `now` is the fallback instant a query window needs when nothing names the data's time.
 */
export function reportingClock(
  info: ApiResult<EbmRuntimeInfo> | null,
  now: Date,
  serverDate?: string | null,
): ReportingClock {
  const clock = info?.ok ? info.data.dataset?.clock : undefined;
  const declared = clock ? valid(clock.as_of ?? clock.anchor) : null;
  if (declared !== null) {
    return { now: declared, reference: `${WORDED.format(declared)} UTC`, basis: "dataset" };
  }
  const server = valid(serverDate);
  if (server !== null) {
    return { now: server, reference: null, basis: "server" };
  }
  return { now, reference: null, basis: "none" };
}

/** The header's statement of the clock, or null when nothing names it. */
export function dataClockText(clock: ReportingClock): string | null {
  if (clock.basis === "none") return null;
  return clock.basis === "dataset"
    ? `Data as of ${formatDataTime(clock.now.toISOString())}`
    : `API time ${formatDataTime(clock.now.toISOString())}`;
}

const BASIS_NAME = { dataset: "the data clock", server: "the API's response time" } as const;

/**
 * How far `iso` is before the clock, in words that name the basis ("12 days before the data clock"), or null when
 * the clock names nothing (the caller then shows the absolute timestamp) or `iso` is not an instant.
 * `unit: "hours"` words anything under 48 hours in hours, and a gap under an hour is "less than an hour".
 */
export function relativeAge(iso: string | null, clock: ReportingClock, unit: "days" | "hours" = "days"): string | null {
  const then = valid(iso);
  if (then === null || clock.basis === "none") return null;
  const hours = Math.max(0, Math.floor((clock.now.getTime() - then.getTime()) / 3_600_000));
  const name = BASIS_NAME[clock.basis];
  if (unit === "hours") {
    if (hours < 1) return `less than an hour before ${name}`;
    if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} before ${name}`;
  }
  const days = Math.floor(hours / 24);
  return days === 0 ? `the same day as ${name}` : `${days} day${days === 1 ? "" : "s"} before ${name}`;
}

/** The `from`/`to` of a window of `days` that ends at `end`. */
export function windowEnding(end: Date, days: number): { from: string; to: string } {
  return { from: new Date(end.getTime() - days * 86_400_000).toISOString(), to: end.toISOString() };
}
