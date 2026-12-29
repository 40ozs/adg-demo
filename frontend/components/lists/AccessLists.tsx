"use client";

/**
 * The effective-access lists (D-ADG-2, owner section 2): the directories or shares an identity can reach, and the
 * identities that can reach one directory.
 *
 * The name columns (a directory, a share, a server, an identity's key) are ordered by the server in SQL. The engine
 * columns (Access, Rights, Narrower layer, Certainty) depend on what the unchanged access engine says, which is
 * stored nowhere: the server runs the engine over every candidate, then orders, then slices ("evaluate-all"). Past
 * its candidate cap or its time budget the server refuses that sort (`sort_not_available`, reason `candidate_limit`)
 * and names the narrowing it supports; the list then keeps its previous order and page and says so. The browser
 * computes no access and orders nothing.
 */
import Link from "next/link";

import { limitingLayerLabel, rightsSummary } from "@/lib/access";
import { segment } from "@/lib/api/browser";
import type {
  PrincipalAccessView,
  PrincipalResourcesResponse,
  ResourceAccessView,
  ResourcePrincipalsResponse,
} from "@/lib/contracts";
import { explainHref } from "@/lib/explanation";
import { chainPrincipals } from "@/lib/identity";
import { directoryHref, shareHref } from "@/lib/resources";
import { ORDERS, RIGHTS_ORDER_NOTE } from "@/lib/sort-orders";
import { EnumerationNotice, FindingsNotice, Rights, TokenSummary, Verdict } from "@/components/EffectiveAccess";
import { PrincipalChain, PrincipalName } from "@/components/Identity";

import { AdgList, type ListColumn, type ListFilter } from "./AdgList";
import type { NarrowingSpec } from "./Narrowing";
import { ambiguousIn, remember } from "./ambiguity";
import { Text } from "./cells";

const A_Z = ["A–Z", "Z–A"] as const;

/** What the engine columns mean, said once under the list (D-ADG-5: presentation orders, never a risk hierarchy). */
function EngineOrderNote() {
  return (
    <p className="muted" role="note">
      Access orders {ORDERS.verdict.values.join(", ").replaceAll("_", " ")}; an answer the engine could not settle is
      last. Narrower layer orders {ORDERS.limitingLayer.values.join(", ").replaceAll("_", " ")}; unknown is last.{" "}
      {RIGHTS_ORDER_NOTE} Ordering by these columns makes the server evaluate every candidate; when there are too many it
      says so and names how to narrow the list.
    </p>
  );
}

/* ----------------------------------------------------------------- what one identity can reach */

/** The narrowing the server supports (B3): a share has no path hierarchy, so it takes a share-name start instead. */
const NARROW_DIRECTORIES: readonly NarrowingSpec[] = [
  { id: "server", label: "Server", placeholder: "one file server, e.g. fs01" },
  { id: "path_prefix", label: "Path prefix", placeholder: "a directory and everything under it, e.g. \\\\fs01\\data" },
];
const NARROW_SHARES: readonly NarrowingSpec[] = [
  { id: "server", label: "Server", placeholder: "one file server, e.g. fs01" },
  { id: "share", label: "Share", placeholder: "the start of a share name" },
];

type Subject = "share" | "directory";

const reachItems = (response: PrincipalResourcesResponse) => response.items;
const reachId = (item: ResourceAccessView) => `${item.resource.key}|${item.share?.key ?? ""}`;
const nameOf = (item: ResourceAccessView, subject: Subject) =>
  subject === "share" && item.share ? (item.share.name ?? item.share.key) : (item.resource.path ?? item.resource.key);

/** Shares: the SMB share key sorts by server then name; the other two name keys are the server and the name alone. */
function reachColumns(subject: Subject, principalKey: string): ListColumn<ResourceAccessView>[] {
  const first: ListColumn<ResourceAccessView> =
    subject === "share"
      ? {
          id: "share",
          label: "Share",
          mandatory: true,
          sortKey: "share",
          sortLabels: ["server, then name A–Z", "server, then name Z–A"],
          cell: (item) => <ReachName item={item} subject={subject} />,
        }
      : {
          id: "resource",
          label: "Directory",
          mandatory: true,
          sortKey: "resource",
          sortLabels: A_Z,
          cell: (item) => <ReachName item={item} subject={subject} />,
        };
  return [
    first,
    {
      id: "access",
      label: "Access",
      sortKey: "access",
      sortLabels: ["granted first", "no grant first"],
      cell: (item) => <Verdict access={item.access} certainty={item.certainty} />,
    },
    { id: "rights", label: "Rights", sortKey: "rights", sortLabels: ["lowest mask first", "highest mask first"], cell: (item) => <Rights rights={item.rights} /> },
    {
      id: "layer",
      label: "Narrower layer",
      sortKey: "layer",
      sortLabels: ["both first", "unknown first"],
      cell: (item) => limitingLayerLabel(item.limiting_layer),
    },
    { id: "certainty", label: "Certainty", visible: false, sortKey: "certainty", sortLabels: ["certain first", "uncertain first"], cell: (item) => item.certainty.replace("_", " ") },
    ...(subject === "share"
      ? ([
          { id: "server", label: "Server", visible: false, sortKey: "server", sortLabels: A_Z, cell: (item) => <Text value={item.share?.server_key} /> },
          { id: "name", label: "Share name", visible: false, sortKey: "name", sortLabels: A_Z, cell: (item) => <Text value={item.share?.name} /> },
        ] satisfies ListColumn<ResourceAccessView>[])
      : []),
    { id: "explain", label: "Why", cell: (item) => <Link href={explainHref(principalKey, item.resource.key)}>Explain</Link> },
  ];
}

function ReachName({ item, subject }: { item: ResourceAccessView; subject: Subject }) {
  const name = nameOf(item, subject);
  return (
    <>
      {/* A directory's name is its path, held to one line like any identifier. */}
      {subject === "share" && item.share ? (
        <Link href={shareHref(item.share.key)} className="identifier" title={name}>
          {name}
        </Link>
      ) : (
        <Link href={directoryHref(item.resource.key)} className="identifier" title={name}>
          {name}
        </Link>
      )}
      {!item.resource.observed && <div className="ace-notes status-warn">no run has read this directory&apos;s descriptor</div>}
      {item.conditions.length > 0 && <div className="ace-notes">{item.conditions.join(" · ")}</div>}
    </>
  );
}

/**
 * The effective-right summary, scoped out loud to the rows it was computed from: a summary over one page is not a
 * summary over the estate, and saying so is the whole value of it.
 */
function RightSummary({ items, subject }: { items: readonly ResourceAccessView[]; subject: string }) {
  const summary = rightsSummary(items);
  if (summary.rows.length === 0) return null;
  return (
    <div className="banner banner-info" role="status">
      <h2>
        Effective rights across the {items.length} {subject} on this page
      </h2>
      <p>
        {summary.rows.map((row) => `${row.count} × ${row.category}`).join(", ")}.
        {summary.uncertain > 0 && (
          <>
            {" "}
            {summary.uncertain === 1
              ? "One of them is a bound rather than a measurement."
              : `${summary.uncertain} of them are bounds rather than measurements.`}
          </>
        )}
      </p>
      <p className="muted">This counts the rows on this page only. It is not a total for the estate.</p>
    </div>
  );
}

/**
 * The directories or shares one identity can reach. Rows that grant nothing are here on purpose: the API returns every
 * candidate the ACLs named, and "on the ACL and holding no access" is the distinction the engine exists to draw. The
 * total counts candidates, not grants.
 */
export function ReachList({ principalKey, subject }: { principalKey: string; subject: Subject }) {
  const what = subject === "share" ? "shares" : "directories";
  return (
    <AdgList<ResourceAccessView, PrincipalResourcesResponse>
      tableId="effective-access-resource"
      what={what}
      noun={subject === "share" ? "share" : "directory"}
      caption={`${subject === "share" ? "Shares" : "Directories"} this identity can reach`}
      path={`/api/v1/access/principals/${segment(principalKey)}/${subject === "share" ? "shares" : "resources"}`}
      itemsOf={reachItems}
      idOf={reachId}
      columns={reachColumns(subject, principalKey)}
      narrowing={subject === "share" ? NARROW_SHARES : NARROW_DIRECTORIES}
      defaultSort={subject === "share" ? "share" : "resource"}
      defaultSortLabel={subject === "share" ? "By server, then share" : "By directory"}
      note={(response) => (
        <>
          <TokenSummary token={response.token} />
          <RightSummary items={response.items} subject={what} />
          <EngineOrderNote />
        </>
      )}
    />
  );
}

/* ------------------------------------------------------------ who can reach one directory */

const principalItems = (response: ResourcePrincipalsResponse) => remember(response.items, (item) => item.principal);
const principalId = (item: PrincipalAccessView) => item.principal.key;

/** `members` on the resource-principals route: the one narrowing it has besides its name keys (users only, or groups too). */
const MEMBERS: ListFilter<PrincipalAccessView> = {
  id: "members",
  label: "Members",
  options: [
    { value: "users", label: "Accounts only", api: { members: "users" } },
    { value: "all", label: "Accounts and nested groups", api: { members: "all" } },
  ],
};
const PRINCIPAL_FILTERS = [MEMBERS];

function principalColumns(explainOn: string | undefined): ListColumn<PrincipalAccessView>[] {
  return [
    {
      id: "identity",
      label: "Identity",
      mandatory: true,
      sortKey: "identity",
      sortLabels: A_Z,
      cell: (item) => <PrincipalName principal={item.principal} ambiguous={ambiguousIn(item)} />,
    },
    {
      id: "access",
      label: "Access",
      sortKey: "access",
      sortLabels: ["granted first", "no grant first"],
      cell: (item) => (
        <>
          <Verdict access={item.access} certainty={item.certainty} />
          {item.conditions.length > 0 && <div className="ace-notes">{item.conditions.join(" · ")}</div>}
        </>
      ),
    },
    { id: "rights", label: "Rights", sortKey: "rights", sortLabels: ["lowest mask first", "highest mask first"], cell: (item) => <Rights rights={item.rights} /> },
    {
      id: "through",
      label: "Reaches it through",
      sortKey: "through",
      sortLabels: A_Z,
      cell: (item) =>
        item.via.length === 0 ? (
          <span className="muted">the ACL names this identity directly</span>
        ) : (
          <ul className="via-list">
            {item.via.map((entry) => (
              <li key={entry.principal.key}>
                <PrincipalName principal={entry.principal} />
                {entry.path.length > 1 && (
                  <span className="muted">
                    {" — "}
                    <PrincipalChain principals={chainPrincipals(entry.path, entry.path_principals)} />
                  </span>
                )}
                {entry.assumed && <span className="muted"> (assumed, not observed)</span>}
              </li>
            ))}
          </ul>
        ),
    },
    {
      id: "layer",
      label: "Narrower layer",
      visible: false,
      sortKey: "layer",
      sortLabels: ["both first", "unknown first"],
      cell: (item) => limitingLayerLabel(item.limiting_layer),
    },
    { id: "certainty", label: "Certainty", visible: false, sortKey: "certainty", sortLabels: ["certain first", "uncertain first"], cell: (item) => item.certainty.replace("_", " ") },
    { id: "key", label: "Storage key", visible: false, sortKey: "key", sortLabels: A_Z, cell: (item) => <code className="identifier">{item.principal.key}</code> },
    ...(explainOn !== undefined
      ? ([{ id: "explain", label: "Why", cell: (item) => <Link href={explainHref(item.principal.key, explainOn)}>Explain</Link> }] satisfies ListColumn<PrincipalAccessView>[])
      : []),
  ];
}

/**
 * Every identity the engine can show holding rights on one directory. The "Reaches it through" column is the point: an
 * identity is usually here because of a group, and the chain that put it here is the thing an administrator removes.
 * The total is a lower bound while the enumeration is incomplete, and then the list says it is not everybody.
 */
export function ResourcePrincipalsList({ resourceKey, explainOn }: { resourceKey: string; explainOn?: string }) {
  return (
    <AdgList<PrincipalAccessView, ResourcePrincipalsResponse>
      tableId="effective-access-principal"
      what="identities"
      noun="identity"
      caption="Identities with access"
      path={`/api/v1/access/resources/${segment(resourceKey)}/principals`}
      itemsOf={principalItems}
      idOf={principalId}
      columns={principalColumns(explainOn)}
      filters={PRINCIPAL_FILTERS}
      defaultSort="key"
      defaultSortLabel="By identity key"
      note={(response) => (
        <>
          <p className="muted">
            Access path: <code>{response.access_path}</code>.
            {response.share
              ? " The share ACL above this directory is part of the answer."
              : " No share was involved in this evaluation."}
          </p>
          <EnumerationNotice enumeration={response.enumeration} />
          <FindingsNotice findings={response.findings} />
          <EngineOrderNote />
        </>
      )}
    />
  );
}
