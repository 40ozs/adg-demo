"use client";

import Link from "next/link";

import { segment } from "@/lib/api/browser";
import type { AlertDetailResponse, AlertEventView, AlertView, AlertsResponse } from "@/lib/contracts";
import { statusTone, statusWording, suppressionNotice, suppressionReasonWording, triggerWording } from "@/lib/alerts";
import type { ReportingClock } from "@/lib/clock";

import { AdgList, type ListColumn, type ListFilter, substringHelp } from "./AdgList";
import { Instant } from "./cells";

const TRIGGERS = [
  "watched_group_membership_changed",
  "watched_resource_acl_changed",
  "watched_access_expanded",
  "critical_risk_finding_opened",
] as const;

const itemsOf = (response: AlertsResponse) => response.items;
const idOf = (alert: AlertView) => alert.alert_key;
export const alertHref = (key: string) => `/risks/alerts/${encodeURIComponent(key)}`;

const FILTERS: ListFilter<AlertView>[] = [
  { id: "trigger", label: "Trigger", options: TRIGGERS.map((value) => ({ value, label: triggerWording(value), api: { trigger: value } })) },
  {
    id: "status",
    label: "State",
    options: [
      { value: "open", label: "Open", api: { status: "open" } },
      { value: "resolved", label: "Resolved", api: { status: "resolved" } },
    ],
  },
];

const A_Z = ["A–Z", "Z–A"] as const;
const COUNT = ["fewest first", "most first"] as const;
const TIME = ["oldest first", "newest first"] as const;

function columns(clock: ReportingClock): ListColumn<AlertView>[] {
  return [
    {
      id: "state",
      label: "State",
      sortKey: "state",
      sortLabels: ["open first", "resolved first"],
      cell: (a) => <span className={`badge status-${statusTone(a)}`}>{statusWording(a)}</span>,
    },
    {
      id: "summary",
      label: "What",
      mandatory: true,
      sortKey: "summary",
      sortLabels: A_Z,
      cell: (a) => (
        <>
          <Link href={alertHref(a.alert_key)}>{a.summary}</Link>
          <br />
          <span className="muted">{triggerWording(a.trigger)}</span>
        </>
      ),
    },
    { id: "watch_label", label: "Watch", sortKey: "watch_label", sortLabels: A_Z, cell: (a) => a.watch_label ?? "estate-wide" },
    { id: "last_raised_at", label: "Last raised", sortKey: "last_raised_at", sortFirst: "desc", sortLabels: TIME, cell: (a) => <Instant value={a.last_raised_at} clock={clock} /> },
    {
      id: "occurrence_count",
      label: "Occurrences",
      sortKey: "occurrence_count",
      sortFirst: "desc",
      sortLabels: COUNT,
      cell: (a) => {
        const held = suppressionNotice(a);
        return (
          <>
            {a.occurrence_count}
            {held !== null && (
              <>
                <br />
                <span className="status-warn" title={held}>
                  {a.suppressed_total} not delivered
                </span>
              </>
            )}
          </>
        );
      },
    },
    { id: "trigger", label: "Trigger", visible: false, sortKey: "trigger", sortLabels: A_Z, cell: (a) => triggerWording(a.trigger) },
    { id: "first_raised_at", label: "First raised", visible: false, sortKey: "first_raised_at", sortFirst: "desc", sortLabels: TIME, cell: (a) => <Instant value={a.first_raised_at} clock={clock} /> },
    { id: "last_notified_at", label: "Last notified", visible: false, sortKey: "last_notified_at", sortFirst: "desc", sortLabels: TIME, cell: (a) => <Instant value={a.last_notified_at} clock={clock} /> },
    { id: "suppressed_total", label: "Not delivered", visible: false, sortKey: "suppressed_total", sortFirst: "desc", sortLabels: COUNT, cell: (a) => a.suppressed_total },
  ];
}

function note(response: AlertsResponse) {
  return response.items.length === 0 ? (
    <div className="card">
      <h2>No alerts</h2>
      <p>
        Nothing matched. Read that together with the delivery queue above and the watches: with no watch configured,
        three of the four triggers cannot fire at all.
      </p>
    </div>
  ) : null;
}

/**
 * Alerts (D-ADG-1): the feed is server-sorted and server-filtered over every alert; the default is every state, newest
 * first. Search (`q`) arrives with lane B2 and is offered once the API declares it.
 */
export function AlertsList({ clock }: { clock: ReportingClock }) {
  return (
    <AdgList<AlertView, AlertsResponse>
      tableId="alerts"
      what="alerts"
      noun="alert"
      path="/api/v1/alerts"
      itemsOf={itemsOf}
      idOf={idOf}
      filters={FILTERS}
      columns={columns(clock)}
      defaultSort="-last_raised_at"
      defaultSortLabel="Newest first"
      searchable
      searchPlaceholder="What, watch, or resource"
      searchHelp={substringHelp("the alert's text, its watch, its trigger, and the resource, share and identity it names")}
      note={note}
    />
  );
}

/* ------------------------------------------------------------ one alert's occurrences */

const eventsOf = (response: AlertDetailResponse) => response.events;
const eventsPageOf = (response: AlertDetailResponse) => response.events_page;
const eventId = (event: AlertEventView) => event.event_id;
const WHEN = ["oldest first", "newest first"] as const;

function eventColumns(clock: ReportingClock): ListColumn<AlertEventView>[] {
  return [
    { id: "transition", label: "What happened", mandatory: true, sortKey: "transition", sortLabels: ["raised first", "resolved first"], cell: (e) => e.transition },
    { id: "occurred_at", label: "When", sortKey: "occurred_at", sortFirst: "desc", sortLabels: WHEN, cell: (e) => <Instant value={e.occurred_at} clock={clock} /> },
    {
      id: "notified",
      label: "Delivered",
      sortKey: "notified",
      sortLabels: ["held back first", "delivered first"],
      cell: (e) => <span className={e.notified ? "status-ok" : "status-warn"}>{e.notified ? "yes" : "no"}</span>,
    },
    { id: "folds", label: "Stands for", sortKey: "folds", sortFirst: "desc", sortLabels: COUNT, cell: (e) => e.folds },
    {
      id: "suppression_reason",
      label: "Why not",
      sortKey: "suppression_reason",
      sortLabels: ["identical first", "watch off first"],
      cell: (e) => suppressionReasonWording(e.suppression_reason) ?? "—",
    },
    { id: "summary", label: "Summary", visible: false, sortKey: "summary", sortLabels: A_Z, cell: (e) => e.summary },
    { id: "recorded_at", label: "Recorded", visible: false, sortKey: "recorded_at", sortFirst: "desc", sortLabels: WHEN, cell: (e) => <Instant value={e.recorded_at} clock={clock} /> },
  ];
}

/**
 * Every occurrence of one alert (D-ADG-1, D-ADG-4): paged and sorted by the server over all of them, with an exact
 * total. Occurrences that were not delivered are rows like the rest; a cooldown that left no record would be
 * indistinguishable afterwards from a pipeline that dropped them.
 */
export function AlertEventsList({ alertKey, clock }: { alertKey: string; clock: ReportingClock }) {
  return (
    <AdgList<AlertEventView, AlertDetailResponse>
      tableId="alert-occurrences"
      what="occurrences"
      noun="occurrence"
      caption="Occurrences of this alert"
      path={`/api/v1/alerts/${segment(alertKey)}`}
      itemsOf={eventsOf}
      pageOf={eventsPageOf}
      idOf={eventId}
      columns={eventColumns(clock)}
      defaultSort="-occurred_at"
      defaultSortLabel="Newest first"
    />
  );
}
