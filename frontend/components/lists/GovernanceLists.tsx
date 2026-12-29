"use client";

import Link from "next/link";
import { type ReactNode, useCallback, useMemo, useState } from "react";

import { BulkDecisionBar } from "@/components/DecisionForm";
import type {
  CampaignListResponse,
  CampaignView,
  ItemListResponse,
  ItemView,
  StoredSimulationView,
  StoredSimulationsResponse,
} from "@/lib/contracts";
import { scopeLabel } from "@/lib/governance";
import { segment } from "@/lib/api/browser";
import { ORDERS } from "@/lib/sort-orders";

import { AdgList, type ListColumn, type ListFilter } from "./AdgList";
import { Instant } from "./cells";

const A_Z = ["A–Z", "Z–A"] as const;
const COUNT = ["fewest first", "most first"] as const;
const WHEN = ["oldest first", "newest first"] as const;

/* ------------------------------------------------------------------------ campaigns */

const campaignsOf = (r: CampaignListResponse) => r.items;
const campaignId = (c: CampaignView) => c.campaign_id;

const CAMPAIGN_COLUMNS: ListColumn<CampaignView>[] = [
  {
    id: "name",
    label: "Campaign",
    mandatory: true,
    sortKey: "name",
    sortLabels: A_Z,
    cell: (c) => (
      <>
        <Link href={`/governance/campaigns/${c.campaign_id}`}>{c.name}</Link>
        <div className="muted">
          {c.focus === "principal" ? "By identity" : "By resource"} · {c.scopes.map((scope) => scopeLabel(scope)).join(", ")}
        </div>
      </>
    ),
  },
  { id: "status", label: "Status", sortKey: "status", sortLabels: ["draft first", "canceled first"], cell: (c) => c.status },
  { id: "baseline_at", label: "Frozen against", sortKey: "baseline_at", sortFirst: "desc", sortLabels: WHEN, cell: (c) => <Instant value={c.baseline_at} /> },
  { id: "due_at", label: "Due", sortKey: "due_at", sortLabels: ["soonest first", "latest first"], cell: (c) => (c.due_at === null ? "—" : <Instant value={c.due_at} />) },
  { id: "item_count", label: "Items", sortKey: "item_count", sortFirst: "desc", sortLabels: COUNT, cell: (c) => c.item_count.toLocaleString() },
  { id: "focus", label: "Focus", visible: false, sortKey: "focus", sortLabels: A_Z, cell: (c) => (c.focus === "principal" ? "By identity" : "By resource") },
  { id: "comment_requirement", label: "Comment", visible: false, sortKey: "comment_requirement", sortLabels: A_Z, cell: (c) => c.comment_requirement },
  { id: "created_at", label: "Created", visible: false, sortKey: "created_at", sortFirst: "desc", sortLabels: WHEN, cell: (c) => <Instant value={c.created_at} /> },
  { id: "created_by_subject", label: "Created by", visible: false, sortKey: "created_by_subject", sortLabels: A_Z, cell: (c) => c.created_by_subject },
  { id: "generated_at", label: "Generated", visible: false, sortKey: "generated_at", sortFirst: "desc", sortLabels: WHEN, cell: (c) => <Instant value={c.generated_at} /> },
  { id: "activated_at", label: "Activated", visible: false, sortKey: "activated_at", sortFirst: "desc", sortLabels: WHEN, cell: (c) => <Instant value={c.activated_at} /> },
  { id: "closed_at", label: "Closed", visible: false, sortKey: "closed_at", sortFirst: "desc", sortLabels: WHEN, cell: (c) => <Instant value={c.closed_at} /> },
];

/** Review campaigns, newest first; a campaign is frozen against an instant, so what a reviewer certifies is what was true then. */
export function CampaignsList() {
  return (
    <AdgList<CampaignView, CampaignListResponse>
      tableId="campaigns"
      what="campaigns"
      noun="campaign"
      path="/api/v1/governance/campaigns"
      itemsOf={campaignsOf}
      idOf={campaignId}
      columns={CAMPAIGN_COLUMNS}
      defaultSort="-created_at"
      defaultSortLabel="Newest first"
    />
  );
}

/* ----------------------------------------------------------------------- campaign items */

const itemId = (i: ItemView) => i.item_id;
const name = (item: ItemView) => item.principal_display_name ?? item.principal_sid;

const STATUS: ListFilter<ItemView> = {
  id: "status",
  label: "Status",
  options: ORDERS.itemStatus.values.map((value) => ({ value, label: value === "pending" ? "Pending only" : "Decided only", api: { status: value } })),
};

/**
 * One campaign's items. The server pages and sorts the whole campaign; the selection for a bulk answer is kept here
 * across pages, and the bulk bar sees only items this reader has actually been shown (it refuses a mixed batch).
 *
 * "Evidence" is how the item's history is known (observed, inferred, backfilled, unobserved), not the access engine's
 * certainty, so the column is labelled for what it is.
 */
export function CampaignItemsList({
  campaignId: id,
  commentRequirement,
  canDecide,
  fixed,
}: {
  campaignId: string;
  commentRequirement: string;
  canDecide: boolean;
  /** Scope from the page: mine, target_key, principal_key. */
  fixed: Record<string, string | undefined>;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [seen, setSeen] = useState<Record<string, ItemView>>({});
  const read = useCallback((r: ItemListResponse) => {
    setSeen((current) => ({ ...current, ...Object.fromEntries(r.items.map((item) => [item.item_id, item])) }));
    return r.items;
  }, []);
  const toggle = useCallback(
    (itemKey: string, on: boolean) => setSelected((cur) => (on ? [...cur, itemKey] : cur.filter((k) => k !== itemKey))),
    [],
  );

  const columns = useMemo<ListColumn<ItemView>[]>(
    () => [
      ...(canDecide
        ? [
            {
              id: "select",
              label: "Select",
              cell: (item: ItemView): ReactNode => (
                <input
                  type="checkbox"
                  aria-label={`Select ${name(item)}`}
                  checked={selected.includes(item.item_id)}
                  onChange={(event) => toggle(item.item_id, event.target.checked)}
                />
              ),
            },
          ]
        : []),
      {
        id: "principal",
        label: "Identity",
        mandatory: true,
        sortKey: "principal",
        sortLabels: A_Z,
        // The label falls back to the SID when there is no display name.
        cell: (item) => (
          <>
            <Link href={`/governance/items/${item.item_id}`} prefetch={false}>
              {name(item)}
            </Link>{" "}
            <a className="muted" href={`/governance/campaigns/${id}?principal=${encodeURIComponent(item.principal_key)}`} title="Every grant this identity has in this campaign">
              (all theirs)
            </a>
          </>
        ),
      },
      {
        id: "target",
        label: "Target",
        sortKey: "target",
        sortLabels: A_Z,
        cell: (item) => (
          <a
            href={`/governance/campaigns/${id}?target=${encodeURIComponent(item.target_key)}`}
            title={`Everyone named on ${item.target_path ?? item.target_key} in this campaign`}
            className="identifier"
          >
            {item.target_path ?? item.target_key}
          </a>
        ),
      },
      { id: "grants", label: "Entries", sortKey: "grants", sortFirst: "desc", sortLabels: COUNT, cell: (item) => item.grants.length },
      { id: "certainty", label: "Evidence", sortKey: "certainty", sortLabels: ["observed first", "unobserved first"], cell: (item) => item.certainty },
      { id: "status", label: "Status", sortKey: "status", sortLabels: ["pending first", "decided first"], cell: (item) => item.status },
      { id: "principal_sid", label: "Identity SID", visible: false, sortKey: "principal_sid", sortLabels: ["lowest first", "highest first"], cell: (item) => <code className="identifier">{item.principal_sid}</code> },
      { id: "focus", label: "Focus", visible: false, sortKey: "focus", sortLabels: A_Z, cell: (item) => item.focus },
      { id: "target_kind", label: "Target kind", visible: false, sortKey: "target_kind", sortLabels: A_Z, cell: (item) => item.target_kind },
      { id: "decided_at", label: "Decided", visible: false, sortKey: "decided_at", sortFirst: "desc", sortLabels: WHEN, cell: (item) => <Instant value={item.decided_at} /> },
      { id: "created_at", label: "Created", visible: false, sortKey: "created_at", sortFirst: "desc", sortLabels: WHEN, cell: (item) => <Instant value={item.created_at} /> },
    ],
    [canDecide, selected, toggle, id],
  );

  return (
    <>
      {canDecide ? (
        <BulkDecisionBar campaignId={id} items={Object.values(seen)} selected={selected} commentRequirement={commentRequirement} />
      ) : null}
      <AdgList<ItemView, ItemListResponse>
        tableId="campaign-items"
        what="items"
        noun="item"
        path={`/api/v1/governance/campaigns/${segment(id)}/items`}
        itemsOf={read}
        idOf={itemId}
        fixed={fixed}
        filters={[STATUS]}
        columns={columns}
        defaultSort="target"
        defaultSortLabel="By target"
        note={() => (
          <p className="muted">
            Each item is one grant — an identity and a target — with every entry that creates it. Evidence says how the item&rsquo;s history is
            known, not how certain the access is.
          </p>
        )}
      />
    </>
  );
}

/* ------------------------------------------------------------------------ simulations */

const simulationsOf = (r: StoredSimulationsResponse) => r.simulations;
const simulationId = (s: StoredSimulationView) => s.simulation_id;

const SIMULATION_COLUMNS: ListColumn<StoredSimulationView>[] = [
  {
    id: "name",
    label: "Proposal",
    mandatory: true,
    sortKey: "name",
    sortLabels: A_Z,
    cell: (s) => (
      <>
        <Link href={`/simulations/${s.simulation_id}`}>{s.name}</Link>
        {s.description && <p className="muted">{s.description}</p>}
      </>
    ),
  },
  {
    id: "change_count",
    label: "Changes",
    sortKey: "change_count",
    sortFirst: "desc",
    sortLabels: COUNT,
    cell: (s) => (
      <>
        {s.change_count}
        <p className="muted">{s.changes[0]?.description}</p>
      </>
    ),
  },
  {
    id: "created_at",
    label: "Written",
    sortKey: "created_at",
    sortFirst: "desc",
    sortLabels: WHEN,
    cell: (s) => (
      <>
        <Instant value={s.created_at} />
        {s.created_by && <p className="muted">{s.created_by}</p>}
      </>
    ),
  },
  {
    id: "baseline",
    label: "Baseline",
    sortKey: "baseline",
    sortLabels: ["current first", "stale first"],
    cell: (s) => (s.baseline.stale ? <span className="status-warn">the estate has moved since</span> : <span className="muted">current</span>),
  },
  { id: "updated_at", label: "Updated", visible: false, sortKey: "updated_at", sortFirst: "desc", sortLabels: WHEN, cell: (s) => <Instant value={s.updated_at} /> },
  { id: "created_by", label: "Written by", visible: false, sortKey: "created_by", sortLabels: A_Z, cell: (s) => s.created_by ?? <span className="muted">not recorded</span> },
  { id: "description", label: "Description", visible: false, sortKey: "description", sortLabels: A_Z, cell: (s) => s.description ?? <span className="muted">none</span> },
  { id: "baseline_kind", label: "Baseline kind", visible: false, sortKey: "baseline_kind", sortLabels: A_Z, cell: (s) => s.baseline.kind },
];

/** Stored what-if proposals, newest first. */
export function SimulationsList() {
  return (
    <AdgList<StoredSimulationView, StoredSimulationsResponse>
      tableId="simulations"
      what="proposals"
      noun="proposal"
      path="/api/v1/simulations"
      itemsOf={simulationsOf}
      idOf={simulationId}
      columns={SIMULATION_COLUMNS}
      defaultSort="-created_at"
      defaultSortLabel="Newest first"
    />
  );
}
