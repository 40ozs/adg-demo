"use client";

import type { CollectionOperations, CollectorErrorGroup } from "@/lib/contracts";
import { formatUtc } from "@/lib/operations";

import { AdgList, type ListColumn } from "./AdgList";

const itemsOf = (response: CollectionOperations) => response.errors;
const pageOf = (response: CollectionOperations) => response.errors_page;
const idOf = (group: CollectorErrorGroup) => group.code;
const A_Z = ["A–Z", "Z–A"] as const;

const COLUMNS: ListColumn<CollectorErrorGroup>[] = [
  {
    id: "code",
    label: "Code",
    mandatory: true,
    sortKey: "code",
    sortLabels: A_Z,
    cell: (g) => (
      <>
        <code>{g.code}</code>
        {g.is_widespread && <div className="badge badge-deny">widespread</div>}
      </>
    ),
  },
  { id: "count", label: "Count", sortKey: "count", sortFirst: "desc", sortLabels: ["fewest first", "most first"], cell: (g) => g.count },
  { id: "collectors", label: "Collectors", sortKey: "collectors", sortLabels: A_Z, cell: (g) => g.collectors.join(", ") },
  { id: "latest_occurred_at", label: "Most recent", sortKey: "latest_occurred_at", sortFirst: "desc", sortLabels: ["oldest first", "newest first"], cell: (g) => formatUtc(g.latest_occurred_at) },
  {
    id: "examples",
    label: "Examples",
    sortKey: "examples",
    sortLabels: A_Z,
    cell: (g) =>
      g.sample_targets.length === 0 ? (
        "—"
      ) : (
        <ul className="via-list">
          {g.sample_targets.map((target) => (
            <li key={target}>
              <code>{target}</code>
            </li>
          ))}
        </ul>
      ),
  },
];

/**
 * Collector failures grouped by code (D-ADG-1, D-ADG-4): the server pages and sorts every code (the most reported first
 * unless asked otherwise) and counts them exactly. A "widespread" code is reported by more than one collector, so it is
 * rarely one object.
 */
export function ErrorGroupsList() {
  return (
    <AdgList<CollectorErrorGroup, CollectionOperations>
      tableId="collector-failures"
      // The page also holds the run history, which owns the unprefixed part of the address.
      urlPrefix="collector-failures."
      what="error codes"
      noun="error code"
      caption="Collector failures, grouped by code"
      path="/api/v1/collection/operations"
      itemsOf={itemsOf}
      pageOf={pageOf}
      idOf={idOf}
      columns={COLUMNS}
      defaultSort="-count"
      defaultSortLabel="Most reported first"
    />
  );
}
