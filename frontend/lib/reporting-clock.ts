import { fetchDemoInfo } from "@/lib/api/adg";
import type { ApiResult } from "@/lib/api/client";
import type { RuntimeInfo } from "@/lib/contracts";
import type { EbmRuntimeInfo } from "@/lib/ebm-contracts.generated";

/**
 * Where a default reporting window ends (EBM PR-02, ADG-G8).
 *
 * A demo of the frozen synthetic dataset declares its clock in C3 (`dataset.clock` of
 * `GET /api/v1/demo/info`, copied from the vendored manifest). Its changes stop there, so a
 * window that ends today drifts off the data and, once the data is older than the window,
 * reads as empty. A demo window ends at that declared reference time instead, and the page
 * says so with `reference`. Everything else keeps real time: production, a demo without a
 * declared clock (the small reference estate), and an API that does not answer.
 *
 * Only the default Changes and Overview windows use this. An explicit instant (Compare, impact)
 * is the reader's own, and sessions and every other security clock never read it.
 */
export interface ReportingClock {
  /** The instant default windows end at. */
  now: Date;
  /** The declared synthetic reference time, worded for the page; null on real time. */
  reference: string | null;
}

// No ISO date: the Overview gate refuses a yyyy-mm-dd in Recent changes (it would read as a change time).
const WORDED = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "long",
  timeStyle: "short",
  timeZone: "UTC",
});

/** The clock a C3 document declares, or real time when it declares none. */
export function reportingClock(info: ApiResult<EbmRuntimeInfo> | null, now: Date): ReportingClock {
  const clock = info?.ok ? info.data.dataset?.clock : undefined;
  const declared = clock ? new Date(clock.as_of ?? clock.anchor) : null;
  if (declared === null || Number.isNaN(declared.getTime())) {
    return { now, reference: null };
  }
  return { now: declared, reference: `${WORDED.format(declared)} UTC` };
}

/**
 * From the page's own `/runtime` read (the shell's, cached per request): production makes no
 * extra read, and only a demo runtime asks for its C3 clock.
 */
export async function fetchReportingClock(
  runtime: Promise<ApiResult<RuntimeInfo>>,
  now: Date,
): Promise<ReportingClock> {
  const mode = await runtime;
  if (!mode.ok || mode.data.runtime_mode !== "demo") {
    return { now, reference: null };
  }
  return reportingClock(await fetchDemoInfo(), now);
}

/** The `from`/`to` of a window of `days` that ends at `end`. */
export function windowEnding(end: Date, days: number): { from: string; to: string } {
  return { from: new Date(end.getTime() - days * 86_400_000).toISOString(), to: end.toISOString() };
}
