import { fetchDemoInfo } from "@/lib/api/adg";
import type { ApiResult } from "@/lib/api/client";
import { reportingClock, type ReportingClock } from "@/lib/clock";
import type { RuntimeInfo } from "@/lib/contracts";

/**
 * The one data clock, server side: its documents are read here and everything else is `lib/clock.ts` (pure, so a
 * client list can word an age the same way). See there for the order of preference and the rule that no relative
 * age is ever measured from the browser's or the web server's own clock.
 */
export * from "@/lib/clock";

/**
 * From the page's own `/runtime` read (the shell's, cached per request): production makes no extra read and takes
 * its clock from that answer's `Date`; only a demo runtime asks for its C3 clock.
 */
export async function fetchReportingClock(
  runtime: Promise<ApiResult<RuntimeInfo>>,
  now: Date,
): Promise<ReportingClock> {
  const mode = await runtime;
  const modeDate = mode.ok ? mode.date : undefined;
  if (!mode.ok || mode.data.runtime_mode !== "demo") {
    return reportingClock(null, now, modeDate);
  }
  const info = await fetchDemoInfo();
  return reportingClock(info, now, info?.ok ? (info.date ?? modeDate) : modeDate);
}
