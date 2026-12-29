import type { JSX } from "react";

import { Badge, type BadgeTone } from "enterprise-ui";

import { formatDataTime, type ReportingClock, relativeAge } from "@/lib/clock";
import { type StatusDomain, statusOf } from "@/lib/status";

/** An instant in UTC, with how long before the data clock it was when the clock names one (never the browser's). */
export function Instant({ value, clock }: { value: string | null | undefined; clock?: ReportingClock | null }): JSX.Element {
  if (value === null || value === undefined || value === "") return <span className="muted">not recorded</span>;
  const age = clock ? relativeAge(value, clock) : null;
  return (
    <time dateTime={value} title={age ?? undefined}>
      {formatDataTime(value)}
      {age === null ? null : <span className="muted-inline"> · {age}</span>}
    </time>
  );
}

export function YesNo({ value }: { value: boolean | null | undefined }): JSX.Element {
  return value === null || value === undefined ? <span className="muted">not reported</span> : <>{value ? "yes" : "no"}</>;
}

export function Text({ value }: { value: string | number | null | undefined }): JSX.Element {
  return value === null || value === undefined || value === "" ? <span className="muted">not reported</span> : <>{value}</>;
}

export function Ident({ value }: { value: string | null | undefined }): JSX.Element {
  return value === null || value === undefined || value === "" ? (
    <span className="muted">not reported</span>
  ) : (
    <code className="identifier" title={value}>
      {value}
    </code>
  );
}

const TONE: Record<string, BadgeTone> = { danger: "danger", warning: "warning", neutral: "neutral", success: "success", info: "info" };

/** A status word through the one status dictionary: text first, tone redundant. */
export function StatusBadge({ domain, value }: { domain: StatusDomain; value: string }): JSX.Element {
  const status = statusOf(domain, value);
  return (
    <Badge tone={TONE[status.tone] ?? "neutral"}>
      {status.symbol ? <span aria-hidden="true">{status.symbol} </span> : null}
      {status.label}
    </Badge>
  );
}
