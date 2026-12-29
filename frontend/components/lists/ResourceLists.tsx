"use client";

import Link from "next/link";

import type { AllSharesResponse, DirectoriesResponse, NtfsResourceSummary, ServerSummary, ServersResponse, ShareSummary, SharesResponse } from "@/lib/contracts";
import { accessHref } from "@/lib/access-view";
import { segment } from "@/lib/api/browser";
import { directoryHref, serverHref, shareHref } from "@/lib/resources";

import { AdgList, type ListColumn, type ListFilter, substringHelp } from "./AdgList";
import type { NarrowingSpec } from "./Narrowing";
import { Ident, Text, YesNo } from "./cells";

const A_Z = ["A–Z", "Z–A"] as const;
const COUNT = ["fewest first", "most first"] as const;
const NO_YES = ["No first", "Yes first"] as const;

const SERVER_COLUMNS: ListColumn<ServerSummary>[] = [
  {
    id: "name",
    label: "Server",
    mandatory: true,
    sortKey: "name",
    sortLabels: A_Z,
    cell: (s) => <Link href={serverHref(s.key)}>{s.name}</Link>,
  },
  { id: "dns_host_name", label: "DNS name", sortKey: "dns_host_name", sortLabels: A_Z, cell: (s) => <Text value={s.dns_host_name} /> },
  { id: "operating_system", label: "Operating system", sortKey: "operating_system", sortLabels: A_Z, cell: (s) => <Text value={s.operating_system} /> },
  // Null is "no run established this", never a guessed false.
  { id: "is_domain_member", label: "Domain member", sortKey: "is_domain_member", sortLabels: NO_YES, cell: (s) => <YesNo value={s.is_domain_member} /> },
  { id: "share_count", label: "Shares", sortKey: "share_count", sortFirst: "desc", sortLabels: COUNT, cell: (s) => s.share_count },
  { id: "netbios_name", label: "NetBIOS name", visible: false, sortKey: "netbios_name", sortLabels: A_Z, cell: (s) => <Text value={s.netbios_name} /> },
  { id: "computer_sid", label: "Computer SID", visible: false, sortKey: "computer_sid", sortLabels: ["lowest first", "highest first"], cell: (s) => <Ident value={s.computer_sid} /> },
  { id: "domain_sid", label: "Domain SID", visible: false, sortKey: "domain_sid", sortLabels: ["lowest first", "highest first"], cell: (s) => <Ident value={s.domain_sid} /> },
  { id: "server_key", label: "Storage key", visible: false, sortKey: "server_key", sortLabels: A_Z, cell: (s) => <Ident value={s.key} /> },
];

const serversOf = (response: ServersResponse) => response.items;
const serverId = (server: ServerSummary) => server.key;

/** Servers (D-ADG-1, D-ADG-9): the server pages, searches and sorts every column over the whole set the caller may read. */
export function ServersList() {
  return (
    <AdgList<ServerSummary, ServersResponse>
      tableId="servers"
      what="servers"
      noun="server"
      path="/api/v1/servers"
      itemsOf={serversOf}
      idOf={serverId}
      columns={SERVER_COLUMNS}
      defaultSort="server_key"
      defaultSortLabel="By server key"
      searchable
      searchPlaceholder="Name, DNS name, or operating system"
      searchHelp={substringHelp("the server's key, name, DNS name, NetBIOS name and operating system")}
    />
  );
}

const SHARE_COLUMNS: ListColumn<ShareSummary>[] = [
  { id: "name", label: "Share", mandatory: true, sortKey: "name", sortLabels: A_Z, cell: (s) => <Link href={shareHref(s.key)}>{s.name}</Link> },
  { id: "unc_path", label: "UNC path", sortKey: "share", sortLabels: A_Z, cell: (s) => <Ident value={s.unc_path} /> },
  { id: "share_type", label: "Type", sortKey: "share_type", sortLabels: ["disk first", "unknown first"], cell: (s) => s.share_type },
  { id: "local_path", label: "Publishes", sortKey: "local_path", sortLabels: A_Z, cell: (s) => <Ident value={s.local_path} /> },
  { id: "is_administrative", label: "Administrative", sortKey: "is_administrative", sortLabels: NO_YES, cell: (s) => <YesNo value={s.is_administrative} /> },
  { id: "is_hidden", label: "Hidden", sortKey: "is_hidden", sortLabels: NO_YES, cell: (s) => <YesNo value={s.is_hidden} /> },
  {
    id: "carries_file_permissions",
    label: "NTFS layer beneath",
    sortKey: "carries_file_permissions",
    sortLabels: NO_YES,
    cell: (s) => (s.carries_file_permissions ? "yes" : "no NTFS layer beneath it"),
  },
  { id: "description", label: "Description", visible: false, sortKey: "description", sortLabels: A_Z, cell: (s) => <Text value={s.description} /> },
  { id: "caching_mode", label: "Caching", visible: false, sortKey: "caching_mode", sortLabels: A_Z, cell: (s) => <Text value={s.caching_mode} /> },
  { id: "concurrent_user_limit", label: "User limit", visible: false, sortKey: "concurrent_user_limit", sortLabels: COUNT, cell: (s) => <Text value={s.concurrent_user_limit} /> },
  { id: "is_special", label: "Special", visible: false, sortKey: "is_special", sortLabels: NO_YES, cell: (s) => <YesNo value={s.is_special} /> },
];

const sharesOf = (response: SharesResponse) => response.items;
const shareId = (share: ShareSummary) => share.key;

/** The shares one server publishes (D-ADG-1, D-ADG-9). */
export function ServerSharesList({ serverKey }: { serverKey: string }) {
  return (
    <AdgList<ShareSummary, SharesResponse>
      tableId="shares"
      what="shares"
      noun="share"
      path={`/api/v1/servers/${segment(serverKey)}/shares`}
      itemsOf={sharesOf}
      idOf={shareId}
      columns={SHARE_COLUMNS}
      defaultSort="share"
      defaultSortLabel="By share path"
      searchable
      searchPlaceholder="Share name, path, or description"
      searchHelp={substringHelp("the share's name, its UNC path, its description and the local path it publishes")}
    />
  );
}

/* ----------------------------------------------------------------- directories (A-4, contract A-R1) */

const KIND = ["directories first", "files first"] as const;

/** The rows' fields are the sort keys (A-R1: one key per data-bearing scalar column of the row view). */
export const DIRECTORY_COLUMNS: ListColumn<NtfsResourceSummary>[] = [
  { id: "path", label: "Directory", mandatory: true, sortKey: "path", sortLabels: A_Z, cell: (r) => <Link href={directoryHref(r.key)}>{r.path}</Link> },
  { id: "server_key", label: "Server", sortKey: "server_key", sortLabels: A_Z, cell: (r) => <Link href={serverHref(r.server_key)}>{r.server_key}</Link> },
  { id: "share_key", label: "Share", sortKey: "share_key", sortLabels: A_Z, cell: (r) => <Link href={shareHref(r.share_key)}>{r.share_key}</Link> },
  { id: "resource_kind", label: "Kind", sortKey: "resource_kind", sortLabels: KIND, cell: (r) => r.resource_kind },
  { id: "is_acl_boundary", label: "ACL boundary", sortKey: "is_acl_boundary", sortLabels: NO_YES, cell: (r) => (r.is_acl_boundary ? "yes: its own ACL" : "no: inherits from its parent") },
  { id: "declared_ace_count", label: "Entries", sortKey: "declared_ace_count", sortFirst: "desc", sortLabels: COUNT, cell: (r) => r.declared_ace_count },
  // A control, not data: the composer takes the directory and asks for the identity (an investigation is always about one of each).
  {
    id: "investigate",
    label: "Access",
    cell: (r) => <Link href={accessHref({ principal: "", resource: r.key, host: "", accessPath: "remote_smb" }, "investigation")}>Investigate access</Link>,
  },
  { id: "key", label: "Storage key", visible: false, sortKey: "key", sortLabels: A_Z, cell: (r) => <Ident value={r.key} /> },
  { id: "local_path", label: "Local path", visible: false, sortKey: "local_path", sortLabels: A_Z, cell: (r) => <Ident value={r.local_path} /> },
  { id: "parent_path", label: "Parent", visible: false, sortKey: "parent_path", sortLabels: A_Z, cell: (r) => <Ident value={r.parent_path} /> },
  { id: "is_share_root", label: "Share root", visible: false, sortKey: "is_share_root", sortLabels: NO_YES, cell: (r) => <YesNo value={r.is_share_root} /> },
  { id: "depth_from_share_root", label: "Depth", visible: false, sortKey: "depth_from_share_root", sortLabels: ["shallowest first", "deepest first"], cell: (r) => <Text value={r.depth_from_share_root} /> },
  { id: "owner_sid", label: "Owner SID", visible: false, sortKey: "owner_sid", sortLabels: ["lowest first", "highest first"], cell: (r) => <Ident value={r.owner_sid} /> },
  { id: "group_sid", label: "Group SID", visible: false, sortKey: "group_sid", sortLabels: ["lowest first", "highest first"], cell: (r) => <Ident value={r.group_sid} /> },
  { id: "dacl_present", label: "DACL present", visible: false, sortKey: "dacl_present", sortLabels: NO_YES, cell: (r) => <YesNo value={r.dacl_present} /> },
  { id: "dacl_protected", label: "DACL protected", visible: false, sortKey: "dacl_protected", sortLabels: NO_YES, cell: (r) => <YesNo value={r.dacl_protected} /> },
  { id: "inheritance_enabled", label: "Inheritance", visible: false, sortKey: "inheritance_enabled", sortLabels: NO_YES, cell: (r) => <YesNo value={r.inheritance_enabled} /> },
  { id: "boundary_reason", label: "Boundary reason", visible: false, sortKey: "boundary_reason", sortLabels: A_Z, cell: (r) => <Text value={r.boundary_reason} /> },
  { id: "grants_everyone_full_access", label: "Everyone: full control", visible: false, sortKey: "grants_everyone_full_access", sortLabels: NO_YES, cell: (r) => <YesNo value={r.grants_everyone_full_access} /> },
  { id: "denies_everyone", label: "Denies Everyone", visible: false, sortKey: "denies_everyone", sortLabels: NO_YES, cell: (r) => <YesNo value={r.denies_everyone} /> },
];

const DIRECTORY_FILTERS: ListFilter<NtfsResourceSummary>[] = [
  {
    id: "acl_boundary",
    label: "ACL boundary",
    options: [
      { value: "true", label: "Own ACL (boundary)", api: { acl_boundary: "true" } },
      { value: "false", label: "Inherits from its parent", api: { acl_boundary: "false" } },
    ],
  },
  {
    id: "resource_kind",
    label: "Kind",
    options: [
      { value: "directory", label: "Directories", api: { resource_kind: "directory" } },
      { value: "file", label: "Files", api: { resource_kind: "file" } },
    ],
  },
];

// Exact-match keys, not searches: they are chips with a remove button and travel with the sort and every page.
const DIRECTORY_NARROWING: NarrowingSpec[] = [
  { id: "server", label: "Server", placeholder: "server key, e.g. fs01" },
  { id: "share", label: "Share", placeholder: "share key, e.g. fs01|Finance" },
];

const directoriesOf = (response: DirectoriesResponse) => response.items;
const directoryId = (row: NtfsResourceSummary) => row.key;
// The sentence is the server's, word for word: it says how the term was read. `q_note` says when the term can match nothing,
// so an empty list is not read as a clean estate.
const interpretationOf = (response: DirectoriesResponse | AllSharesResponse) => (
  <>
    {response.interpretation ? (
      <p className="muted" role="status" data-interpretation>
        {response.interpretation}
      </p>
    ) : null}
    {response.q_note ? (
      <p className="computed" role="note" data-q-note>
        {response.q_note}
      </p>
    ) : null}
  </>
);

/** Directories (A-4): every current NTFS directory the caller may read, paged, searched, filtered and sorted by the server. */
export function DirectoriesList() {
  return (
    <AdgList<NtfsResourceSummary, DirectoriesResponse>
      tableId="directories"
      what="directories"
      noun="directory"
      path="/api/v1/directories"
      itemsOf={directoriesOf}
      idOf={directoryId}
      columns={DIRECTORY_COLUMNS}
      filters={DIRECTORY_FILTERS}
      narrowing={DIRECTORY_NARROWING}
      defaultSort="path"
      defaultSortLabel="By path"
      searchable
      searchPlaceholder="Path, \\server\share or part of a name"
      searchHelp="A UNC path or a server name matches the start of the path; anything else is matched as part of the path, not case sensitive. The line above the table says how your term was read. At least 2 characters; it combines with the filters, the sort and the page."
      note={interpretationOf}
    />
  );
}

/* ----------------------------------------------------------------- every share on every server (A-R4) */

const SHARE_BY = (id: string) => SHARE_COLUMNS.find((c) => c.id === id) as ListColumn<ShareSummary>;

/** The 13 keys of the row view (B5): one column each, the control column aside. The per-server list orders the UNC path as `share`; this one as `unc_path`. */
export const ALL_SHARE_COLUMNS: ListColumn<ShareSummary>[] = [
  SHARE_BY("name"),
  { id: "server_key", label: "Server", sortKey: "server_key", sortLabels: A_Z, cell: (s) => <Link href={serverHref(s.server_key)}>{s.server_key}</Link> },
  { ...SHARE_BY("unc_path"), sortKey: "unc_path" },
  SHARE_BY("share_type"),
  SHARE_BY("local_path"),
  SHARE_BY("is_administrative"),
  SHARE_BY("is_hidden"),
  SHARE_BY("carries_file_permissions"),
  // A control, not data: an investigation is about one identity and one directory, so the composer takes the share's root and asks for the identity.
  {
    id: "investigate",
    label: "Access",
    cell: (s) => <Link href={accessHref({ principal: "", resource: s.unc_path, host: "", accessPath: "remote_smb" }, "investigation")}>Investigate access</Link>,
  },
  SHARE_BY("description"),
  SHARE_BY("caching_mode"),
  SHARE_BY("concurrent_user_limit"),
  SHARE_BY("is_special"),
  { id: "key", label: "Storage key", visible: false, sortKey: "key", sortLabels: A_Z, cell: (s) => <Ident value={s.key} /> },
];

const ALL_SHARES_NARROWING: NarrowingSpec[] = [{ id: "server", label: "Server", placeholder: "server name, e.g. fs01" }];
const allSharesOf = (response: AllSharesResponse) => response.items;

/** Shares (A-R4): every current share of every server the caller may read, paged, searched, narrowed to a server and sorted by the server. */
export function AllSharesList() {
  return (
    <AdgList<ShareSummary, AllSharesResponse>
      tableId="all-shares"
      what="shares"
      noun="share"
      path="/api/v1/shares"
      itemsOf={allSharesOf}
      idOf={shareId}
      columns={ALL_SHARE_COLUMNS}
      narrowing={ALL_SHARES_NARROWING}
      defaultSort="key"
      defaultSortLabel="By storage key"
      searchable
      searchPlaceholder="Share name, \\server or \\server\prefix"
      searchHelp="Search reads your term the way global search does: part of a share name, whatever its case; \\server for every share on that server; \\server\fin for that server's shares whose name starts with fin. The line above the table says how it was read. At least 2 characters; it combines with the server, the sort and the page."
      note={interpretationOf}
    />
  );
}
