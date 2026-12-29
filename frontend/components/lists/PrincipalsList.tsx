"use client";

import { useMemo } from "react";

import type { DirectoryKind, ListedPrincipalView, PrincipalListResponse } from "@/lib/contracts";
import { ambiguousLabels, principalKindLabel } from "@/lib/identity";
import { Sid } from "@/components/Facts";
import { PrincipalName } from "@/components/Identity";

import { AdgList, type ListColumn, type ListFilter, substringHelp } from "./AdgList";
import { Text, YesNo } from "./cells";

// Whether a name is ambiguous is a property of the page it is in: remembered per row when the page is read.
const AMBIGUOUS = new WeakMap<object, Set<string>>();
const itemsOf = (response: PrincipalListResponse): readonly ListedPrincipalView[] => {
  const labels = ambiguousLabels(response.items);
  for (const item of response.items) AMBIGUOUS.set(item, labels);
  return response.items;
};
const idOf = (item: ListedPrincipalView) => item.key;

const name: ListColumn<ListedPrincipalView> = {
  id: "name",
  label: "Name",
  mandatory: true,
  sortKey: "name",
  sortLabels: ["A–Z", "Z–A"],
  cell: (p) => <PrincipalName principal={p} {...(AMBIGUOUS.get(p) ? { ambiguous: AMBIGUOUS.get(p) } : {})} />,
};
const account: ListColumn<ListedPrincipalView> = {
  id: "sam_account_name",
  label: "Account name",
  sortKey: "sam_account_name",
  sortLabels: ["A–Z", "Z–A"],
  cell: (p) => <Text value={p.sam_account_name} />,
};
const sid: ListColumn<ListedPrincipalView> = {
  id: "sid",
  label: "SID",
  sortKey: "sid",
  sortLabels: ["lowest first", "highest first"],
  cell: (p) => <Sid value={p.sid} />,
};

const USERS: ListColumn<ListedPrincipalView>[] = [
  name,
  account,
  { id: "user_principal_name", label: "User principal name", sortKey: "user_principal_name", sortLabels: ["A–Z", "Z–A"], cell: (p) => <Text value={p.user_principal_name} /> },
  sid,
  { id: "enabled", label: "Enabled", sortKey: "enabled", sortLabels: ["No first", "Yes first"], cell: (p) => <YesNo value={p.enabled} /> },
  { id: "direct_group_count", label: "Direct groups", sortKey: "direct_group_count", sortFirst: "desc", sortLabels: ["fewest first", "most first"], cell: (p) => p.direct_group_count },
  { id: "kind", label: "Kind", visible: false, sortKey: "kind", sortLabels: ["user first", "unresolved first"], cell: (p) => principalKindLabel(p) },
];

const GROUPS: ListColumn<ListedPrincipalView>[] = [
  name,
  account,
  { id: "kind", label: "Kind", sortKey: "kind", sortLabels: ["user first", "unresolved first"], cell: (p) => principalKindLabel(p) },
  { id: "group_scope", label: "Scope", sortKey: "group_scope", sortLabels: ["global first", "unknown first"], cell: (p) => <Text value={p.group_scope?.replace(/_/g, " ")} /> },
  sid,
  { id: "direct_member_count", label: "Direct members", sortKey: "direct_member_count", sortFirst: "desc", sortLabels: ["fewest first", "most first"], cell: (p) => p.direct_member_count },
  { id: "direct_group_count", label: "Parent groups", sortKey: "direct_group_count", sortFirst: "desc", sortLabels: ["fewest first", "most first"], cell: (p) => p.direct_group_count },
];

const EXCLUDE_LOCAL: ListFilter<ListedPrincipalView> = {
  id: "exclude_local",
  label: "Local groups",
  options: [{ value: "1", label: "Exclude local groups", api: { exclude_local: "true" } }],
};

/**
 * The Users and Groups directories (D-ADG-1): the server pages, searches for a substring of a name or SID (2 to 256 characters), filters and sorts
 * every column over the whole directory. Local groups can be left out (a Domain Local group is an Active Directory group
 * and stays), filtered by the API so that the total and the pages count only what is shown.
 */
export function PrincipalsList({ kind }: { kind: DirectoryKind }) {
  const filters = useMemo(() => (kind === "groups" ? [EXCLUDE_LOCAL] : []), [kind]);
  return (
    <AdgList<ListedPrincipalView, PrincipalListResponse>
      tableId={kind}
      what={kind}
      noun={kind === "users" ? "user" : "group"}
      path="/api/v1/principals"
      itemsOf={itemsOf}
      idOf={idOf}
      fixed={{ kind }}
      filters={filters}
      columns={kind === "users" ? USERS : GROUPS}
      defaultSort="principal_key"
      defaultSortLabel="By account key"
      searchable
      searchPlaceholder="Name, account name, or SID (2 characters or more)"
      searchHelp={`${substringHelp("a display name, an account name, a user principal name, or a SID")} DOMAIN\\name matches on the part after the backslash.`}
    />
  );
}
