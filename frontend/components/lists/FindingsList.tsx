"use client";

import Link from "next/link";
import { useMemo } from "react";

import type { ReportingClock } from "@/lib/clock";
import type { FindingsResponse, FindingSummaryView, RiskRuleView } from "@/lib/contracts";
import { confidenceWording, hiddenByStatus, subjectLabel } from "@/lib/risks";
import { ORDERS } from "@/lib/sort-orders";
import { findingHref } from "@/lib/table/legacy-links";

import { AdgList, type ListColumn, type ListFilter, substringHelp } from "./AdgList";
import { Ident, Instant, StatusBadge, Text } from "./cells";

const itemsOf = (response: FindingsResponse) => response.items;
/** What the list says about itself: how many findings its status filter hides, and that an empty answer is not a clean estate. */
function note(response: FindingsResponse) {
  const shown = (response.filters as { status?: string[] }).status ?? ["open"];
  const hidden = hiddenByStatus(response.status_counts, shown);
  return (
    <>
      {hidden > 0 && (
        <p className="muted" role="status">
          {hidden} finding(s) are not shown because of the status filter in use. A finding that was true in March is
          a fact about March; resolved ones are kept, never deleted.
        </p>
      )}
      {response.items.length === 0 && (
        <p role="note">
          Nothing matched these filters. That is not the same as a clean estate: the counts above are taken over
          everything the last evaluation covered, and the banner above them says how much of the estate that was.
        </p>
      )}
    </>
  );
}

const idOf = (finding: FindingSummaryView) => finding.key;
export { findingHref };

/**
 * Findings (D-ADG-1, D-ADG-9): the server filters, searches and sorts the complete authorized set. The Finding column
 * is the human rule title and what it is about, and links to the finding's own page.
 */
export function FindingsList({
  rules,
  clock,
  place,
  principal,
}: {
  rules: readonly RiskRuleView[];
  clock: ReportingClock;
  place?: string | undefined;
  principal?: string | undefined;
}) {
  const filters = useMemo<ListFilter<FindingSummaryView>[]>(
    () => [
      {
        id: "severity",
        label: "Severity",
        options: ORDERS.severity.values.map((value) => ({ value, label: value, api: { severity: value } })),
      },
      {
        id: "status",
        label: "Status",
        defaultValue: "open",
        options: [
          { value: "open", label: "Open", api: { status: "open" } },
          { value: "resolved", label: "Resolved", api: { status: "resolved" } },
          { value: "all", label: "Open and resolved", api: { status: "open,resolved" } },
        ],
      },
      {
        id: "confidence",
        label: "Confidence",
        options: ORDERS.confidence.values.map((value) => ({ value, label: value, api: { confidence: value } })),
      },
      {
        id: "rule",
        label: "Rule",
        options: rules.filter((r) => r.enabled).map((r) => ({ value: r.rule_id, label: r.title, api: { rule: r.rule_id } })),
      },
    ],
    [rules],
  );
  const columns = useMemo<ListColumn<FindingSummaryView>[]>(
    () => [
      {
        id: "title",
        label: "Finding",
        mandatory: true,
        sortKey: "title",
        sortLabels: ["A–Z", "Z–A"],
        cell: (f) => (
          <>
            <Link href={findingHref(f.key)}>{f.title}</Link>
            <br />
            <span className="muted">{subjectLabel(f)}</span>
          </>
        ),
      },
      {
        id: "severity",
        label: "Severity",
        sortKey: "severity",
        sortLabels: ["most severe first", "least severe first"],
        cell: (f) => <StatusBadge domain="severity" value={f.severity} />,
      },
      {
        id: "where",
        label: "Where",
        sortKey: "where",
        sortLabels: ["A–Z", "Z–A"],
        cell: (f) => (
          <>
            <Ident value={subjectLabel(f)} />
            {f.subject.principal_key !== null && f.subject.resource_key !== null ? (
              <>
                <br />
                <span className="muted for-principal">
                  for <Ident value={f.subject.principal_key} />
                </span>
              </>
            ) : null}
          </>
        ),
      },
      {
        id: "confidence",
        label: "Confidence",
        sortKey: "confidence",
        sortLabels: ["strongest first", "weakest first"],
        cell: (f) => <span title={confidenceWording(f.confidence)}>{f.confidence}</span>,
      },
      {
        id: "first_detected_at",
        label: "First seen",
        sortKey: "first_detected_at",
        sortFirst: "desc",
        sortLabels: ["oldest first", "newest first"],
        cell: (f) => <Instant value={f.first_detected_at} clock={clock} />,
      },
      {
        id: "last_evaluated_at",
        label: "Last confirmed",
        sortKey: "last_evaluated_at",
        sortFirst: "desc",
        sortLabels: ["oldest first", "newest first"],
        cell: (f) => <Instant value={f.last_evaluated_at} clock={clock} />,
      },
      {
        id: "evidence_count",
        label: "Evidence",
        sortKey: "evidence_count",
        sortFirst: "desc",
        sortLabels: ["fewest first", "most first"],
        cell: (f) => <Link href={findingHref(f.key)}>{f.evidence_count} record(s)</Link>,
      },
      {
        id: "rule_id",
        label: "Rule",
        visible: false,
        sortKey: "rule_id",
        sortLabels: ["A–Z", "Z–A"],
        cell: (f) => <code className="identifier">{f.rule_id}</code>,
      },
      {
        id: "status",
        label: "Status",
        visible: false,
        sortKey: "status",
        sortLabels: ["open first", "resolved first"],
        cell: (f) => <Text value={f.status} />,
      },
      {
        id: "resolved_at",
        label: "Resolved",
        visible: false,
        sortKey: "resolved_at",
        sortFirst: "desc",
        sortLabels: ["oldest first", "newest first"],
        cell: (f) => <Instant value={f.resolved_at} clock={clock} />,
      },
      {
        id: "occurrence_count",
        label: "Times seen",
        visible: false,
        sortKey: "occurrence_count",
        sortFirst: "desc",
        sortLabels: ["fewest first", "most first"],
        cell: (f) => f.occurrence_count,
      },
    ],
    [clock],
  );
  return (
    <AdgList<FindingSummaryView, FindingsResponse>
      tableId="findings"
      what="findings"
      noun="finding"
      path="/api/v1/risks/findings"
      itemsOf={itemsOf}
      idOf={idOf}
      fixed={{ place, principal }}
      multi={["status"]}
      filters={filters}
      columns={columns}
      defaultSort="severity"
      defaultSortLabel="Most severe first"
      searchable
      searchPlaceholder="Rule, resource, share, or identity"
      searchHelp={substringHelp("the rule's title and id, the resource, the share and the identity")}
      note={note}
    />
  );
}
