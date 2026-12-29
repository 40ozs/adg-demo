"use client";

import { useMemo } from "react";

import type { ScanRunList, ScanRunSummary } from "@/lib/contracts";
import { formatUtc } from "@/lib/operations";
import { ORDERS } from "@/lib/sort-orders";

import { AdgList, type ListColumn, type ListFilter } from "./AdgList";
import { StatusBadge, Text, YesNo } from "./cells";

const itemsOf = (response: ScanRunList) => response.items;
const idOf = (run: ScanRunSummary) => run.run_id;
const A_Z = ["A–Z", "Z–A"] as const;
const COUNT = ["fewest first", "most first"] as const;
const TIME = ["oldest first", "newest first"] as const;

const COLUMNS: ListColumn<ScanRunSummary>[] = [
  { id: "started_at", label: "Started", mandatory: true, sortKey: "started_at", sortFirst: "desc", sortLabels: TIME, cell: (r) => formatUtc(r.started_at) },
  { id: "collector", label: "Collector", sortKey: "collector", sortLabels: A_Z, cell: (r) => r.collector },
  { id: "collector_host", label: "Host", sortKey: "collector_host", sortLabels: A_Z, cell: (r) => r.collector_host },
  {
    id: "status",
    label: "Status",
    sortKey: "status",
    sortLabels: ["worst first", "succeeded first"],
    cell: (r) => (
      <>
        <StatusBadge domain="runStatus" value={r.status} />
        {r.downgrade_reason ? <span className="muted"> ({r.downgrade_reason})</span> : null}
      </>
    ),
  },
  { id: "observation_count_applied", label: "Observations", sortKey: "observation_count_applied", sortFirst: "desc", sortLabels: COUNT, cell: (r) => r.observation_count_applied },
  { id: "error_count", label: "Errors", sortKey: "error_count", sortFirst: "desc", sortLabels: COUNT, cell: (r) => r.error_count },
  { id: "target", label: "Target", sortKey: "target", sortLabels: A_Z, cell: (r) => <Text value={r.target} /> },
  { id: "completed_at", label: "Completed", visible: false, sortKey: "completed_at", sortFirst: "desc", sortLabels: TIME, cell: (r) => (r.completed_at === null ? <span className="muted">not completed</span> : formatUtc(r.completed_at)) },
  { id: "incremental", label: "Incremental", visible: false, sortKey: "incremental", sortLabels: ["No first", "Yes first"], cell: (r) => <YesNo value={r.incremental} /> },
  { id: "mode", label: "Mode", visible: false, sortKey: "mode", sortLabels: A_Z, cell: (r) => r.mode },
  { id: "method", label: "Method", visible: false, sortKey: "method", sortLabels: A_Z, cell: (r) => r.method },
  { id: "collector_version", label: "Collector version", visible: false, sortKey: "collector_version", sortLabels: A_Z, cell: (r) => <Text value={r.collector_version} /> },
  { id: "batch_count_received", label: "Batches received", visible: false, sortKey: "batch_count_received", sortFirst: "desc", sortLabels: COUNT, cell: (r) => r.batch_count_received },
  { id: "downgrade_reason", label: "Why not incremental", visible: false, sortKey: "downgrade_reason", sortLabels: A_Z, cell: (r) => <Text value={r.downgrade_reason} /> },
];

/** The run history (D-ADG-1, D-ADG-4): the server pages and sorts every column over every run; the newest run is first. */
export function ScanRunsList() {
  const filters = useMemo<ListFilter<ScanRunSummary>[]>(
    () => [
      {
        id: "status",
        label: "Status",
        options: ORDERS.runStatus.values.map((value) => ({ value, label: value, api: { status: value } })),
      },
    ],
    [],
  );
  return (
    <AdgList<ScanRunSummary, ScanRunList>
      tableId="scan-runs"
      what="runs"
      noun="run"
      path="/api/v1/scan-runs"
      itemsOf={itemsOf}
      idOf={idOf}
      filters={filters}
      columns={COLUMNS}
      defaultSort="-started_at"
      defaultSortLabel="Newest first"
    />
  );
}
