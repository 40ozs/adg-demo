"use client";

import type {
  CycleView,
  DirectGroupsResponse,
  DirectMemberView,
  DirectMembersResponse,
  EffectiveGroupsResponse,
  EffectiveMemberView,
  EffectiveMembersResponse,
  MemberInclusion,
  TraversalView,
  TrusteeShareView,
  TrusteeSharesResponse,
} from "@/lib/contracts";
import { chainPrincipals, principalKindLabel } from "@/lib/identity";
import { Sid } from "@/components/Facts";
import { segment } from "@/lib/api/browser";
import { shareHref } from "@/lib/resources";
import { PrincipalChain, PrincipalName } from "@/components/Identity";
import { SimulateAction } from "@/components/SimulateLink";
import { ShareAceTable } from "@/components/RawAcl";
import Link from "next/link";

import { AdgList, type ListColumn, type ListFilter } from "./AdgList";
import { ambiguousIn, remember } from "./ambiguity";
import { Instant, YesNo } from "./cells";

const A_Z = ["A–Z", "Z–A"] as const;
const TIME = ["oldest first", "newest first"] as const;
const COUNT = ["fewest first", "most first"] as const;

/* ------------------------------------------------------------ direct memberships */

type Direction = "groups-of" | "members-of";

function directColumns(label: string, subjectKey: string, direction: Direction): ListColumn<DirectMemberView>[] {
  return [
    {
      id: "principal",
      label,
      mandatory: true,
      // The counterpart's label; an unresolved one is its SID, and sorts by it.
      sortKey: "principal",
      sortLabels: A_Z,
      cell: (m) => <PrincipalName principal={m.principal} ambiguous={ambiguousIn(m)} />,
    },
    {
      id: "edge_kind",
      label: "Edge",
      sortKey: "edge_kind",
      sortLabels: A_Z,
      cell: (m) => (
        <>
          {m.edge_kind}
          {m.is_foreign_security_principal && (
            <div className="ace-notes">through a foreign security principal — the real account lives in another domain</div>
          )}
        </>
      ),
    },
    { id: "last_observed_at", label: "Last observed", sortKey: "last_observed_at", sortFirst: "desc", sortLabels: TIME, cell: (m) => <Instant value={m.last_observed_at} /> },
    { id: "first_observed_at", label: "First observed", visible: false, sortKey: "first_observed_at", sortFirst: "desc", sortLabels: TIME, cell: (m) => <Instant value={m.first_observed_at} /> },
    { id: "is_foreign_security_principal", label: "Via foreign security principal", visible: false, sortKey: "is_foreign_security_principal", sortLabels: ["No first", "Yes first"], cell: (m) => <YesNo value={m.is_foreign_security_principal} /> },
    {
      id: "what_if",
      label: "What if",
      cell: (m) => (
        <SimulateAction
          seed={{
            kind: "remove_member",
            group_key: direction === "groups-of" ? m.principal.key : subjectKey,
            member_key: direction === "groups-of" ? subjectKey : m.principal.key,
            edge_kind: m.edge_kind,
            subject_key: direction === "groups-of" ? subjectKey : m.principal.key,
          }}
          title="Measure what removing this membership would do. Nothing is applied."
        />
      ),
    },
  ];
}

const directId = (m: DirectMemberView) => m.principal.key;

/** The groups an identity is directly inside. Keyset-paged, sorted by every column on the server. */
export function DirectGroupsList({ principalKey }: { principalKey: string }) {
  return (
    <AdgList<DirectMemberView, DirectGroupsResponse>
      tableId="memberships-direct"
      what="groups"
      noun="group"
      path={`/api/v1/principals/${segment(principalKey)}/groups`}
      fixed={{ scope: "direct" }}
      itemsOf={(r) => remember(r.items, (m) => m.principal)}
      idOf={directId}
      columns={directColumns("Group", principalKey, "groups-of")}
      defaultSort="counterpart_key"
      defaultSortLabel="By group key"
    />
  );
}

/** The identities a group's own membership list names. */
export function DirectMembersList({ groupKey }: { groupKey: string }) {
  return (
    <AdgList<DirectMemberView, DirectMembersResponse>
      tableId="memberships-direct"
      what="members"
      noun="member"
      path={`/api/v1/groups/${segment(groupKey)}/members`}
      itemsOf={(r) => remember(r.items, (m) => m.principal)}
      idOf={directId}
      columns={directColumns("Member", groupKey, "members-of")}
      defaultSort="counterpart_key"
      defaultSortLabel="By member key"
    />
  );
}

/* ---------------------------------------------------------- effective memberships */

/**
 * Whether a traversal finished, and whether it found a loop. An incomplete traversal is a lower bound, and a list
 * rendered from one must not be read as a membership list.
 */
function TraversalNotice({ traversal, cycles, subject }: { traversal: TraversalView; cycles: readonly CycleView[]; subject: string }) {
  if (traversal.complete && cycles.length === 0) return null;
  return (
    <div className="banner banner-warning" role="alert">
      {!traversal.complete && (
        <>
          <h2>This is not the whole list</h2>
          <p>
            The traversal stopped at {traversal.depth_reached} hop(s) after visiting {traversal.nodes_visited} principal(s)
            {traversal.truncation.length > 0 ? ` (${traversal.truncation.join(", ")})` : ""}. More {subject} may qualify; read
            this as a lower bound rather than as a list. It is a limit on the walk, not a finding that nothing else
            qualifies. To get a complete answer, open the direct memberships, or ask about one group at a time.
          </p>
        </>
      )}
      {cycles.length > 0 && (
        <>
          <h2>Membership cycle</h2>
          {cycles.map((cycle) => (
            <p key={cycle.representative_path.join(">")}>
              <code>{cycle.representative_path.join(" → ")}</code>
            </p>
          ))}
          <p className="muted">A group that contains itself is a fault in the directory, not a rendering artifact.</p>
        </>
      )}
    </div>
  );
}

/**
 * Effective memberships (D-ADG-2): the server orders the whole bounded traversal, then slices it, so every column sorts
 * over every row it found. When the traversal was cut off at its limit the total is a lower bound and a sort other than
 * the default is refused (`sort_not_available`, reason `truncated`): the list keeps its order and page and says why. The
 * browser never orders a page of it.
 */
function effectiveColumns(label: string): ListColumn<EffectiveMemberView>[] {
  return [
    { id: "principal", label, mandatory: true, sortKey: "principal", sortLabels: A_Z, cell: (m) => <PrincipalName principal={m.principal} ambiguous={ambiguousIn(m)} /> },
    { id: "depth", label: "Hops", sortKey: "depth", sortLabels: COUNT, cell: (m) => m.depth },
    {
      id: "chain",
      label: "Shortest chain",
      sortKey: "chain",
      sortLabels: A_Z,
      cell: (m) => (
        <>
          <PrincipalChain principals={chainPrincipals(m.path, m.path_principals)} />
          {m.via_foreign_security_principal && <div className="ace-notes">via a foreign security principal</div>}
        </>
      ),
    },
    { id: "kind", label: "Kind", visible: false, sortKey: "kind", sortLabels: ["user first", "unresolved first"], cell: (m) => principalKindLabel(m.principal) },
    { id: "sid", label: "SID", visible: false, sortKey: "sid", sortLabels: ["lowest first", "highest first"], cell: (m) => <Sid value={m.principal.sid} /> },
    {
      id: "via_foreign_security_principal",
      label: "Via foreign security principal",
      visible: false,
      sortKey: "via_foreign_security_principal",
      sortLabels: ["No first", "Yes first"],
      cell: (m) => <YesNo value={m.via_foreign_security_principal} />,
    },
  ];
}

const effectiveId = (m: EffectiveMemberView) => m.principal.key;
export const INCLUSIONS: readonly { id: MemberInclusion; label: string }[] = [
  { id: "users", label: "Users only" },
  { id: "non_groups", label: "Everything that is not a group" },
  { id: "all", label: "Including nested groups" },
];
const INCLUDE: ListFilter<EffectiveMemberView> = {
  id: "include",
  label: "Member kinds",
  defaultValue: "non_groups",
  options: INCLUSIONS.map((item) => ({ value: item.id, label: item.label, api: { include: item.id } })),
};

export function EffectiveGroupsList({ principalKey }: { principalKey: string }) {
  return (
    <AdgList<EffectiveMemberView, EffectiveGroupsResponse>
      tableId="memberships-effective"
      what="groups"
      noun="group"
      path={`/api/v1/principals/${segment(principalKey)}/groups`}
      fixed={{ scope: "effective" }}
      itemsOf={(r) => remember(r.items, (m) => m.principal)}
      idOf={effectiveId}
      columns={effectiveColumns("Group")}
      defaultSort="depth"
      defaultSortLabel="Nearest first"
      note={(r) => <TraversalNotice traversal={r.traversal} cycles={r.cycles} subject="groups" />}
    />
  );
}

export function EffectiveMembersList({ groupKey }: { groupKey: string }) {
  return (
    <AdgList<EffectiveMemberView, EffectiveMembersResponse>
      tableId="memberships-effective"
      what="members"
      noun="member"
      path={`/api/v1/groups/${segment(groupKey)}/effective-members`}
      itemsOf={(r) => remember(r.items, (m) => m.principal)}
      idOf={effectiveId}
      filters={[INCLUDE]}
      columns={effectiveColumns("Member")}
      defaultSort="depth"
      defaultSortLabel="Nearest first"
      note={(r) => <TraversalNotice traversal={r.traversal} cycles={r.cycles} subject="members" />}
    />
  );
}

/* ------------------------------------------------------------------ trustee shares */

const shareLabel = (item: TrusteeShareView) => item.share?.unc_path ?? item.share_key;
const trusteeItems = (r: TrusteeSharesResponse) => r.items;
const trusteeId = (item: TrusteeShareView) => item.share_key;

const TRUSTEE_COLUMNS: ListColumn<TrusteeShareView>[] = [
  {
    id: "share",
    label: "Share",
    mandatory: true,
    sortKey: "share",
    sortLabels: A_Z,
    cell: (item) => (
      <>
        <Link href={shareHref(item.share_key)}>{shareLabel(item)}</Link>
        {item.share === null && <p className="status-warn">These entries were collected for a share no run has described.</p>}
        <ShareAceTable id={`trustee-share-acl-${item.share_key}`} entries={item.aces} />
      </>
    ),
  },
  { id: "server", label: "Server", sortKey: "server", sortLabels: A_Z, cell: (item) => item.share?.server_key ?? <span className="muted">not reported</span> },
  { id: "share_type", label: "Type", visible: false, sortKey: "share_type", sortLabels: A_Z, cell: (item) => item.share?.share_type ?? <span className="muted">not reported</span> },
  { id: "local_path", label: "Publishes", visible: false, sortKey: "local_path", sortLabels: A_Z, cell: (item) => item.share?.local_path ?? <span className="muted">not reported</span> },
  { id: "description", label: "Description", visible: false, sortKey: "description", sortLabels: A_Z, cell: (item) => item.share?.description ?? <span className="muted">not reported</span> },
  { id: "caching_mode", label: "Caching", visible: false, sortKey: "caching_mode", sortLabels: A_Z, cell: (item) => item.share?.caching_mode ?? <span className="muted">not reported</span> },
  { id: "concurrent_user_limit", label: "User limit", visible: false, sortKey: "concurrent_user_limit", sortLabels: COUNT, cell: (item) => item.share?.concurrent_user_limit ?? <span className="muted">not reported</span> },
  { id: "is_hidden", label: "Hidden", visible: false, sortKey: "is_hidden", sortLabels: ["No first", "Yes first"], cell: (item) => <YesNo value={item.share?.is_hidden} /> },
  { id: "is_administrative", label: "Administrative", visible: false, sortKey: "is_administrative", sortLabels: ["No first", "Yes first"], cell: (item) => <YesNo value={item.share?.is_administrative} /> },
  { id: "is_special", label: "Special", visible: false, sortKey: "is_special", sortLabels: ["No first", "Yes first"], cell: (item) => <YesNo value={item.share?.is_special} /> },
  { id: "carries_file_permissions", label: "NTFS layer beneath", visible: false, sortKey: "carries_file_permissions", sortLabels: ["No first", "Yes first"], cell: (item) => <YesNo value={item.share?.carries_file_permissions} /> },
];

/**
 * How the entries inside each share are ordered (`ace_sort`, D-ADG-1): any key of the share ACL list. It changes the
 * order of the entries within a share, never which shares are listed or their order; canonical order is the default.
 */
const ACE_ORDERS: readonly (readonly [string, string])[] = [
  ["order_index", "canonical evaluation order"],
  ["ace_type", "deny before allow"],
  ["-ace_type", "allow before deny"],
  ["trustee", "trustee A–Z"],
  ["-trustee", "trustee Z–A"],
  ["trustee_sid", "trustee SID, lowest first"],
  ["permission", "level, read first"],
  ["-permission", "level, full first"],
  ["access_mask", "access mask, lowest first"],
  ["-access_mask", "access mask, highest first"],
  ["-last_observed_at", "last observed, newest first"],
  ["-first_observed_at", "first observed, newest first"],
];
const ACE_ORDER: ListFilter<TrusteeShareView> = {
  id: "entries",
  label: "Order entries by",
  options: ACE_ORDERS.filter(([value]) => value !== "order_index").map(([value, label]) => ({ value, label, api: { ace_sort: value } })),
};

/**
 * Shares whose share-level ACL names this identity. The server orders the shares (by any share column) and, with
 * `ace_sort`, the entries inside each share by any key of the share ACL list; each share's entries are also a complete
 * list that can be re-ordered in the browser over all of them.
 */
export function TrusteeSharesList({ principalKey }: { principalKey: string }) {
  return (
    <AdgList<TrusteeShareView, TrusteeSharesResponse>
      tableId="trustee-shares"
      what="shares"
      noun="share"
      path={`/api/v1/principals/${segment(principalKey)}/shares`}
      itemsOf={trusteeItems}
      idOf={trusteeId}
      columns={TRUSTEE_COLUMNS}
      filters={[ACE_ORDER]}
      defaultSort="share"
      defaultSortLabel="By share path"
      note={(r) => (
        <p className="muted">
          Scope: <code>{r.scope}</code>.{" "}
          {r.scope === "sid"
            ? "Every server where this SID appears, which for a BUILTIN SID spans servers on purpose."
            : "One host-scoped identity on one server."}{" "}
          The server orders the shares; the entries inside each share are in canonical evaluation order unless you choose
          another order above.
        </p>
      )}
    />
  );
}
