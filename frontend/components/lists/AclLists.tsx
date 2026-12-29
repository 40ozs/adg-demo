"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { aceNotes, aceOrigin, aclHashNotes, formatMask } from "@/lib/acl";
import type { NtfsAceView, RawNtfsAclResponse, RawShareAclResponse, ShareAceView } from "@/lib/contracts";
import { segment } from "@/lib/api/browser";
import { NoteList } from "@/components/Facts";
import { PrincipalName } from "@/components/Identity";
import { directoryHref } from "@/lib/resources";
import { SimulateAction } from "@/components/SimulateLink";
import { RIGHTS_ORDER_NOTE } from "@/lib/sort-orders";

import { AdgList, type ListColumn } from "./AdgList";
import { ambiguousIn, remember } from "./ambiguity";
import { Ident, Instant, YesNo } from "./cells";

const A_Z = ["A–Z", "Z–A"] as const;
const TIME = ["oldest first", "newest first"] as const;
const NO_YES = ["No first", "Yes first"] as const;
const BYTES = ["lowest first", "highest first"] as const;

const TypeBadge = ({ type }: { type: string }) => (
  <span className={type === "deny" ? "badge badge-deny" : "badge badge-allow"}>{type}</span>
);
const Order = ({ value }: { value: number | null }) => (value === null ? <span className="muted">unordered</span> : <>{value}</>);

const ACL_NOTE = "The # column is the order Windows evaluates the entries in, and the default order here. Sorting a column orders the whole list; # restores the evaluation order.";

/* ------------------------------------------------------------------ share-level ACL */

const shareEntries = (response: RawShareAclResponse) => remember(response.entries, (e) => e.trustee);
const aceKey = (entry: ShareAceView | NtfsAceView) => entry.ace_key;

function shareColumns(shareKey: string): ListColumn<ShareAceView>[] {
  return [
    { id: "order_index", label: "#", sortKey: "order_index", sortLabels: ["first evaluated first", "last evaluated first"], cell: (e) => <Order value={e.order_index} /> },
    { id: "ace_type", label: "Type", sortKey: "ace_type", sortLabels: ["allow first", "deny first"], cell: (e) => <TypeBadge type={e.ace_type} /> },
    { id: "trustee", label: "Trustee", mandatory: true, sortKey: "trustee", sortLabels: A_Z, cell: (e) => <PrincipalName principal={e.trustee} ambiguous={ambiguousIn(e)} /> },
    {
      id: "right",
      label: "Right",
      sortKey: "right",
      sortLabels: ["levels before masks", "masks before levels"],
      cell: (e) => (
        <>
          <code>{e.right}</code>
          {e.permission && e.access_mask !== null && <span className="muted"> (level and mask both reported)</span>}
        </>
      ),
    },
    { id: "last_observed_at", label: "Last observed", sortKey: "last_observed_at", sortFirst: "desc", sortLabels: TIME, cell: (e) => <Instant value={e.provenance.last_observed_at} /> },
    { id: "first_observed_at", label: "First observed", visible: false, sortKey: "first_observed_at", sortFirst: "desc", sortLabels: TIME, cell: (e) => <Instant value={e.provenance.first_observed_at} /> },
    { id: "trustee_sid", label: "Trustee SID", visible: false, sortKey: "trustee_sid", sortLabels: BYTES, cell: (e) => <Ident value={e.trustee.sid} /> },
    { id: "access_mask", label: "Mask", visible: false, sortKey: "access_mask", sortLabels: BYTES, cell: (e) => (e.access_mask === null ? <span className="muted">not reported</span> : <code>{formatMask(e.access_mask)}</code>) },
    { id: "permission", label: "Level", visible: false, sortKey: "permission", sortLabels: A_Z, cell: (e) => (e.permission === null ? <span className="muted">not reported</span> : e.permission) },
    {
      id: "what_if",
      label: "What if",
      cell: (e) => (
        <SimulateAction seed={{ kind: "remove_share_ace", share_key: shareKey, ace_key: e.ace_key }} title="Measure what removing this entry would do. Nothing is applied." />
      ),
    },
  ];
}

/** The share-level ACL of one share, in evaluation order unless a column is chosen; the server orders the whole list. */
export function ShareAclList({ shareKey }: { shareKey: string }) {
  return (
    <AdgList<ShareAceView, RawShareAclResponse>
      tableId="share-acl"
      what="entries"
      noun="entry"
      path={`/api/v1/shares/${segment(shareKey)}/acl`}
      itemsOf={shareEntries}
      idOf={aceKey}
      columns={shareColumns(shareKey)}
      defaultSort="order_index"
      defaultSortLabel="Evaluation order"
      note={() => <p className="muted">{ACL_NOTE}</p>}
    />
  );
}

/* ---------------------------------------------------------------------- NTFS ACLs */

const ntfsEntries = (response: RawNtfsAclResponse) => remember(response.entries, (e) => e.trustee);

function ntfsColumns(resourceKey: string | undefined): ListColumn<NtfsAceView>[] {
  return [
    { id: "order_index", label: "#", sortKey: "order_index", sortLabels: ["first evaluated first", "last evaluated first"], cell: (e) => <Order value={e.order_index} /> },
    { id: "ace_type", label: "Type", sortKey: "ace_type", sortLabels: ["allow first", "deny first"], cell: (e) => <TypeBadge type={e.ace_type} /> },
    { id: "trustee", label: "Trustee", mandatory: true, sortKey: "trustee", sortLabels: A_Z, cell: (e) => <PrincipalName principal={e.trustee} ambiguous={ambiguousIn(e)} /> },
    {
      id: "rights",
      label: "Rights",
      sortKey: "rights",
      sortLabels: ["lowest mask first", "highest mask first"],
      cell: (e) => {
        const notes = aceNotes(e);
        return (
          <>
            {e.rights.length === 0 ? <span className="muted">no named right in this mask</span> : e.rights.join(", ")}
            {notes.length > 0 && <div className="ace-notes">{notes.join(" · ")}</div>}
          </>
        );
      },
    },
    { id: "access_mask", label: "Mask", sortKey: "access_mask", sortLabels: BYTES, cell: (e) => <code>{formatMask(e.access_mask)}</code> },
    {
      id: "source",
      label: "Source",
      sortKey: "source",
      sortLabels: ["explicit first", "inherited first"],
      cell: (e) => <span className={aceOrigin(e) === "inherited" ? "badge badge-inherited" : "badge badge-explicit"}>{aceOrigin(e)}</span>,
    },
    {
      id: "applies_to_this_object",
      label: "Applies here",
      sortKey: "applies_to_this_object",
      sortLabels: NO_YES,
      cell: (e) => (e.applies_to_this_object ? "yes" : <span className="status-warn">no — inherit-only</span>),
    },
    { id: "inherited_from", label: "Inherited from", visible: false, sortKey: "inherited_from", sortLabels: A_Z, cell: (e) => <Ident value={e.inherited_from} /> },
    { id: "is_inheritable", label: "Inheritable", visible: false, sortKey: "is_inheritable", sortLabels: NO_YES, cell: (e) => <YesNo value={e.is_inheritable} /> },
    { id: "ace_flags", label: "Flags", visible: false, sortKey: "ace_flags", sortLabels: BYTES, cell: (e) => <code>{formatMask(e.ace_flags)}</code> },
    { id: "last_observed_at", label: "Last observed", visible: false, sortKey: "last_observed_at", sortFirst: "desc", sortLabels: TIME, cell: (e) => <Instant value={e.provenance.last_observed_at} /> },
    { id: "first_observed_at", label: "First observed", visible: false, sortKey: "first_observed_at", sortFirst: "desc", sortLabels: TIME, cell: (e) => <Instant value={e.provenance.first_observed_at} /> },
    { id: "trustee_sid", label: "Trustee SID", visible: false, sortKey: "trustee_sid", sortLabels: BYTES, cell: (e) => <Ident value={e.trustee.sid} /> },
    ...(resourceKey === undefined
      ? []
      : [
          {
            id: "what_if",
            label: "What if",
            cell: (e: NtfsAceView): ReactNode => (
              <SimulateAction seed={{ kind: "remove_ntfs_ace", resource_key: resourceKey, ace_key: e.ace_key }} title="Measure what removing this entry would do. Nothing is applied." />
            ),
          },
        ]),
  ];
}

const ntfsNote = (response: RawNtfsAclResponse) => (
  <>
    {response.resource && (
      <p className="muted">
        Directory: <Link href={directoryHref(response.resource.key)}>{response.resource.path}</Link>
      </p>
    )}
    <NoteList notes={aclHashNotes(response.acl_hash)} />
    <p className="muted">
      {ACL_NOTE} {RIGHTS_ORDER_NOTE}
    </p>
  </>
);

/** The NTFS ACL of one directory, or of the directory a share publishes (`path` names which). */
export function NtfsAclList({ path, tableId, resourceKey }: { path: string; tableId: "ntfs-acl" | "root-acl"; resourceKey?: string | undefined }) {
  return (
    <AdgList<NtfsAceView, RawNtfsAclResponse>
      tableId={tableId}
      what="entries"
      noun="entry"
      path={path}
      itemsOf={ntfsEntries}
      idOf={aceKey}
      columns={ntfsColumns(resourceKey)}
      defaultSort="order_index"
      defaultSortLabel="Evaluation order"
      note={ntfsNote}
    />
  );
}
