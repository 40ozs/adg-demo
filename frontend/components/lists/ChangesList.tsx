"use client";

/**
 * Changes (D-ADG-1, D-ADG-9): a compact table, one row per change, that opens in place to show the detail. The server
 * pages, searches (`q`) and sorts it. The time column is the window the change is known to lie in (ADR-0019), never the
 * scan's instant. A sort other than the time classifies the whole window; over the server's budget it is refused
 * (`window_too_large`) and the list says so and names a narrower window.
 */
import { useEffect, useMemo, useState } from "react";

import { browserGet } from "@/lib/api/browser";
import type { AceEditView, ChangeFiltersView, ChangesResponse, ChangeSummaryResponse, ChangeView } from "@/lib/contracts";
import { actionWording, directionWording, kindWording, significanceWording, windowSpan, windowWording } from "@/lib/changes";
import { type ReportingClock, windowEnding } from "@/lib/clock";
import { hrefWith } from "@/lib/paging";
import { ChangeExpansion, ChangeSummaryStrip, SeverityBadge } from "@/components/Changes";

import { AdgList, type ListColumn, type ListFilter, substringHelp } from "./AdgList";

/** A change with the page's ACL edit pairs, so its headline can name the edit it belongs to. */
export interface ChangeRow {
  readonly change: ChangeView;
  readonly edits: readonly AceEditView[];
}

const rowId = ({ change }: ChangeRow) => `${change.kind}:${change.key}:${change.at}`;
const A_Z = ["A–Z", "Z–A"] as const;

const impactHref = (change: ChangeView) => hrefWith("/changes/impact", { kind: change.kind, key: change.key, at: change.at });
const timelineHref = (change: ChangeView) => hrefWith("/changes", { kind: change.kind, key: change.key });

/** The windows an operator asks for, in days (the data clock is where each one ends). */
export const RANGES = [
  { label: "24 hours", days: 1 },
  { label: "7 days", days: 7 },
  { label: "30 days", days: 30 },
  { label: "90 days", days: 90 },
] as const;
export const DEFAULT_DAYS = 7;

const SHOW_EVERYTHING = {
  significance: "security,metadata,noise,undetermined",
  action: "added,modified,removed,first_observed",
} as const;

function filters(clock: ReportingClock): ListFilter<ChangeRow>[] {
  return [
    {
      id: "days",
      label: "Window",
      required: true,
      defaultValue: String(DEFAULT_DAYS),
      options: RANGES.map((range) => ({ value: String(range.days), label: range.label, api: windowEnding(clock.now, range.days) })),
    },
    {
      id: "show",
      label: "Show",
      required: true,
      defaultValue: "permission",
      options: [
        { value: "permission", label: "Permission changes only", api: {} },
        { value: "all", label: "Everything, including first sightings and descriptive changes", api: SHOW_EVERYTHING },
      ],
    },
  ];
}

function columns(): ListColumn<ChangeRow>[] {
  return [
    {
      id: "object",
      label: "Object",
      mandatory: true,
      sortKey: "object",
      sortLabels: A_Z,
      cell: ({ change }) => (
        <>
          <code className="identifier" title={change.key}>
            {change.key}
          </code>
          <div className="muted">{kindWording(change.kind)}</div>
        </>
      ),
    },
    {
      id: "action",
      label: "What happened",
      sortKey: "action",
      sortLabels: ["added first", "first seen first"],
      // A first sighting is "first seen", never "added" (ADR-0019 wording lives in lib/changes).
      cell: ({ change }) => actionWording(change.action).label,
    },
    {
      id: "direction",
      label: "Effect on access",
      sortKey: "direction",
      sortLabels: ["broadened first", "unclear last"],
      cell: ({ change }) => directionWording(change.direction),
    },
    {
      id: "severity",
      label: "Severity",
      sortKey: "severity",
      sortLabels: ["critical first", "info first"],
      cell: ({ change }) => <SeverityBadge severity={change.severity} />,
    },
    {
      id: "at",
      label: "When",
      sortKey: "at",
      sortFirst: "desc",
      sortLabels: ["oldest recorded first", "newest recorded first"],
      // The window with both ends; the order above is by when a collector recorded it, which is not when it happened.
      cell: ({ change }) => (
        <>
          {windowWording(change.window)}{" "}
          <span className="badge" title="How wide the uncertainty about when is">
            ±{windowSpan(change.window)}
          </span>
        </>
      ),
    },
    { id: "kind", label: "Kind", visible: false, sortKey: "kind", sortLabels: A_Z, cell: ({ change }) => kindWording(change.kind) },
    {
      id: "significance",
      label: "Significance",
      visible: false,
      sortKey: "significance",
      sortLabels: ["security first", "unclassified last"],
      cell: ({ change }) => significanceWording(change.significance),
    },
    {
      id: "rule",
      label: "Rule",
      visible: false,
      sortKey: "rule",
      sortLabels: A_Z,
      cell: ({ change }) => (change.rule_ids.length === 0 ? <span className="muted">none fired</span> : change.rule_ids.join(", ")),
    },
  ];
}

const itemsOf = (response: ChangesResponse): readonly ChangeRow[] => response.changes.map((change) => ({ change, edits: response.edits }));

/** The counts over the whole window, taken before the filter: the number that keeps a default from reading as a quiet week. */
function WindowSummary({ filters: applied }: { filters: ChangeFiltersView }) {
  // The search is list state in the address fragment; the summary never carries it.
  const searching = (new URLSearchParams(typeof window === "undefined" ? "" : window.location.hash.slice(1)).get("q") ?? "") !== "";
  const [summary, setSummary] = useState<ChangeSummaryResponse | null | "failed">(null);
  const key = JSON.stringify(applied);
  useEffect(() => {
    let live = true;
    const scope = applied.scope_target !== null && applied.scope_key !== null ? { [applied.scope_target]: applied.scope_key } : {};
    browserGet<ChangeSummaryResponse>("/api/v1/changes/summary", {
      from: applied.window_from,
      to: applied.window_to,
      ...scope,
      ...(applied.kinds === null ? {} : { kind: applied.kinds }),
      action: applied.actions,
      significance: applied.significance,
      min_severity: applied.min_severity,
    }).then(
      (answer) => {
        if (live) setSummary(answer);
      },
      () => {
        if (live) setSummary("failed");
      },
    );
    return () => {
      live = false;
    };
    // `key` is the applied filter set, as text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (summary === "failed") return <p className="muted">The counts for this window could not be read.</p>;
  return summary === null ? null : <ChangeSummaryStrip summary={summary} searching={searching} />;
}

function note(response: ChangesResponse) {
  return (
    <>
      <WindowSummary filters={response.filters} />
      {response.scan_exhausted && (
        <div className="banner banner-warning" role="status">
          <h2>This page is short for a reason its length does not show</h2>
          <p>
            The server stopped examining changes before the window ran out, so more exist beyond this page even though it
            holds fewer than a full one. Narrow the window or name a scope.
          </p>
        </div>
      )}
    </>
  );
}

export type ScopeName = "server" | "share" | "directory" | "principal" | "group";

export function ChangesList({ clock, scope }: { clock: ReportingClock; scope?: { name: ScopeName; key: string } | null }) {
  const filterSet = useMemo(() => filters(clock), [clock]);
  const columnSet = useMemo(() => columns(), []);
  const base = useMemo((): Record<string, string> => {
    return scope ? { [scope.name]: scope.key } : {};
  }, [scope]);
  return (
    <AdgList<ChangeRow, ChangesResponse>
      tableId="changes"
      what="changes"
      noun="change"
      caption="Changes in the window"
      path="/api/v1/changes"
      itemsOf={itemsOf}
      idOf={rowId}
      fixed={base}
      multi={["significance", "action"]}
      filters={filterSet}
      columns={columnSet}
      defaultSort="-at"
      defaultSortLabel="Newest recorded first"
      searchable
      searchPlaceholder="Object, container, rule, or reason"
      searchHelp={substringHelp("the object's key, its container and related object, the rules that fired and the reasons")}
      expansion={{
        label: ({ change }) => `${actionWording(change.action).label} ${change.key}`,
        render: ({ change, edits }) => <ChangeExpansion change={change} edits={edits} impactHref={impactHref} timelineHref={timelineHref} />,
      }}
      note={note}
    />
  );
}

