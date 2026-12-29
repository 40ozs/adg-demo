import type { Metadata } from "next";
import type { JSX } from "react";
import Link from "next/link";

import { fetchCollectionStatus, search } from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import { CoverageCaveat, StateMessage } from "@/components/Banners";
import { Identifier, Sid } from "@/components/Facts";
import { GlobalSearch } from "@/components/GlobalSearch";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { SortableTable } from "@/components/SortableTable";
import type { MatchCountView, SearchCategory, SearchResults } from "@/lib/contracts";
import { hrefWith } from "@/lib/paging";
import { principalHrefForKey } from "@/lib/identity";
import { directoryHref, serverHref, shareHref } from "@/lib/resources";
import { classify, coverageCaveat } from "@/lib/state";
import { documentTitle } from "@/lib/nav";

export const metadata: Metadata = { title: documentTitle("Search") };

/**
 * Search results.
 *
 * Three things are always on this page beside the hits, because without them an empty
 * result is unattributable: how ADG read the term, which categories were truncated, and
 * which the account was not allowed to search. "No group by that name" and "you may not
 * search identities" must never look alike.
 */
export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; sort?: string }>;
}) {
  const [viewer, params] = await Promise.all([currentViewer(), searchParams]);
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }

  const term = (params.q ?? "").trim();
  if (term === "") {
    return (
      <>
        <h1>Search</h1>
        <div className="card">
          <GlobalSearch />
          <p className="muted">
            A SID (<code>S-1-5-21-…</code>), a UNC path (<code>\\FS01\Finance</code>), a
            share name, or part of a display name.
          </p>
        </div>
      </>
    );
  }

  // The lists do not send a 1-character term (the server refuses it); neither does this page. AdgList is a client module, so the number is not imported.
  if (term.length < 2) {
    return (
      <>
        <h1>Search</h1>
        <div className="card">
          <GlobalSearch initialQuery={term} />
          <p className="muted" role="status">
            A search needs at least 2 characters, so nothing was searched for &quot;{term}&quot;. Type a little more of the name, SID or path.
          </p>
        </div>
      </>
    );
  }

  // The server orders each category's top results before it takes them; the page sorts nothing (D-ADG-1).
  const known = SORTS.some((option) => option.key === params.sort);
  const asked = known ? (params.sort as string) : "name";
  const token = viewer.session.accessToken;
  const [coverage, first] = await Promise.all([
    fetchCollectionStatus(token),
    search(token, term, asked === "name" ? undefined : asked),
  ]);
  // A sort the server refuses keeps the term and the default order (A-7): the results do not vanish behind an error.
  const refused =
    !first.ok && asked !== "name" && (first.failure.code === "invalid_sort" || first.failure.code === "sort_not_available");
  const results = refused ? await search(token, term) : first;
  const sort = refused ? "name" : asked;
  const sortNotice = refused || (params.sort !== undefined && !known);

  const state = classify(results, {
    isEmpty: (data) => totalHits(data) === 0,
    coverage: coverage.ok ? coverage.data : null,
    subject: "matches",
  });

  // The readings for which /search prefix-searches directories (SearchQuery.directory_prefix): a UNC path, a server, or a \\server\share.
  const pathTerm = results.ok && ["unc_path", "server", "share"].includes(results.data.interpreted_as);

  return (
    <>
      <h1>Search</h1>
      <p className="muted">Finds identities, servers, shares and directories by SID, name or path.</p>
      <div className="card">
        <GlobalSearch initialQuery={term} />
      </div>

      {results.ok && (
        <p className="muted" role="status">
          {results.data.interpretation}
        </p>
      )}

      {state.kind === "ready" && (
        <CoverageCaveat caveat={coverageCaveat(coverage.ok ? coverage.data : null)} />
      )}
      <StateMessage state={state} />

      {results.ok && results.data.not_searched.length > 0 && (
        <div className="banner banner-warning" role="alert">
          <h2>Some categories were not searched</h2>
          {results.data.not_searched.map((item) => (
            <p key={item.category}>
              <strong>{item.category}:</strong> {reasonSentence(item.reason)}
            </p>
          ))}
          <p className="muted">
            Ask an administrator for the capability named. An empty result below does not mean those objects do not exist.
          </p>
        </div>
      )}

      {sortNotice && (
        <div className="notice" role="status">
          <b>Sort not applied.</b>{" "}
          <span>
            {refused
              ? "The server could not order the results that way. "
              : "The order in this link is not one global search offers. "}
            The results are in name order; your search term is kept.
          </span>
        </div>
      )}

      {state.kind === "ready" && <OrderLinks term={term} sort={sort} />}

      {state.kind === "ready" && (
        <>
          <Category
            title="Identities"
            category="identities"
            data={state.data}
            viewAll={[
              { label: "View all users", href: hrefWith("/identities/users", {}) + hash(term) },
              { label: "View all groups", href: hrefWith("/identities/groups", {}) + hash(term) },
            ]}
            rows={state.data.identities.map((hit) => ({
              key: hit.principal_key,
              href: principalHrefForKey(hit.principal_key),
              primary: hit.display_name ?? hit.sam_account_name ?? hit.sid,
              secondary: hit.sid,
              sid: true,
              note: [
                hit.kind,
                hit.host_key ? `on ${hit.host_key}` : null,
                hit.enabled === false ? "disabled" : null,
                hit.is_deleted ? "deleted" : null,
              ]
                .filter(Boolean)
                .join(" · "),
            }))}
          />
          <Category
            title="Servers"
            category="servers"
            data={state.data}
            viewAll={[{ label: "View all servers", href: "/resources" + hash(term) }]}
            rows={state.data.servers.map((hit) => ({
              key: hit.server_key,
              href: serverHref(hit.server_key),
              primary: hit.name,
              secondary: hit.dns_host_name ?? hit.server_key,
              note: "",
            }))}
          />
          <Category
            title="Shares"
            category="shares"
            data={state.data}
            // One list of every share on every server (A-R4), read the way this search reads the term.
            viewAll={[{ label: "View all shares", href: "/resources/shares" + hash(term) }]}
            rows={state.data.shares.map((hit) => ({
              key: hit.share_key,
              href: shareHref(hit.share_key),
              primary: hit.name,
              secondary: hit.unc_path,
              note: [hit.share_type, hit.description].filter(Boolean).join(" · "),
            }))}
          />
          <Category
            title="Directories"
            category="directories"
            data={state.data}
            // Global search matches directories by path prefix only (a UNC path, a server or a share, by the server's reading); the list also takes any other term (a name, a SID) as part of the path (A-R5). Only for a path reading are the two counts the same.
            viewAll={[
              pathTerm
                ? { label: "View all directories", href: "/resources/directories" + hash(term) }
                : { label: `Search directory paths for \u201c${term}\u201d`, href: "/resources/directories" + hash(term) },
            ]}
            emptyNote={
              pathTerm ? undefined : "Global search matches directories by path only, so this term finds none here. The directories list also finds it inside a path."
            }
            rows={state.data.directories.map((hit) => ({
              key: hit.resource_key,
              href: directoryHref(hit.resource_key),
              primary: hit.path,
              secondary: hit.share_key,
              note: hit.is_acl_boundary ? "ACL boundary" : "inherits from its parent",
            }))}
          />
        </>
      )}
    </>
  );
}

interface Row {
  key: string;
  /** Where the hit leads. A search result that does not lead anywhere is half a feature. */
  href: string;
  primary: string;
  secondary: string;
  /** `secondary` is a SID, so it keeps its end (`Sid`). */
  sid?: boolean;
  note: string;
}

/** The orders the API takes for the top results of every category (`sort` on /search). */
const SORTS = [
  { key: "name", label: "Name" },
  { key: "identifier", label: "Identifier" },
  { key: "detail", label: "Detail" },
] as const;

/** The server's reason as a sentence after a heading that already says "Not searched" (it opens with those words). */
const reasonSentence = (reason: string): string => {
  const text = reason.replace(/^Not searched:\s*/i, "");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** `#q=` for a list that reads its search from the address fragment. */
const hash = (term: string): string => `#q=${encodeURIComponent(term)}`;

function OrderLinks({ term, sort }: { term: string; sort: string }): JSX.Element {
  return (
    <nav aria-label="Order the top results" className="filter-strip">
      <p>
        Top results ordered by:{" "}
        {SORTS.map((option) => (
          <span key={option.key}>
            {option.key === sort ? (
              <strong aria-current="true">{option.label}</strong>
            ) : (
              <Link href={hrefWith("/search", { q: term, sort: option.key === "name" ? null : option.key })}>{option.label}</Link>
            )}{" "}
          </span>
        ))}
      </p>
      <p className="muted">
        The server orders every match and then takes the first few, so the rows shown are the first of the whole answer, not of a
        page. Names match anywhere in the name; paths and SIDs match from the start, as the line above says it read the term; the lists
        that View all opens search inside their own fields, and say which.
      </p>
    </nav>
  );
}

/** How many match, in words: an exact count, or a floor the server stopped counting at. */
function matchWording(count: MatchCountView | undefined, shown: number): string {
  if (count === undefined) return `${String(shown)} shown`;
  const n = count.match_count.toLocaleString("en-US");
  return count.match_count_kind === "exact" ? `${n} matches` : `at least ${n} matches`;
}

function Category({
  title,
  category,
  rows,
  data,
  viewAll,
  emptyNote,
}: {
  title: string;
  category: SearchCategory;
  rows: Row[];
  data: SearchResults;
  viewAll: readonly { label: string; href: string }[];
  /** Replaces the empty sentence when "no match" would overstate what this category searched. */
  emptyNote?: string;
}): JSX.Element | null {
  const skipped = data.not_searched.find((item) => item.category === category);
  const heading = `category-${category}`;
  if (skipped !== undefined) {
    // Neither sorted nor counted: "not searched" is not "no match".
    return (
      <section className="card" aria-labelledby={heading}>
        <h2 id={heading}>{title}</h2>
        <p className="status-warn" role="status">
          <strong>Not searched.</strong> {reasonSentence(skipped.reason)} Ask an administrator for that capability. An empty result here does not mean these objects do not exist.
        </p>
      </section>
    );
  }
  const count = data.match_counts?.[category];
  const truncated = data.truncated.includes(category) || (count !== undefined && count.match_count > rows.length);
  return (
    <section className="card" aria-labelledby={heading}>
      <h2 id={heading}>
        {title} <span className="muted">· {matchWording(count, rows.length)}</span>
      </h2>
      {rows.length === 0 ? (
        <p className="muted">{emptyNote ?? "Nothing in this category matched."}</p>
      ) : (
        <>
          {truncated && (
            <p className="status-warn" role="status">
              Showing the first {rows.length} of {matchWording(count, rows.length)}, in the order chosen above.
            </p>
          )}
          <SortableTable
            id={`search-${category}`}
            complete={false}
            // These are the first rows, so no sort is offered (the table says so); the complete list sorts every column.
            nextAction={viewAll.some((link) => link.label.startsWith("View all")) ? "To order every match, use the View all link below." : undefined}
            columns={[
              { label: "Name" },
              { label: "Identifier" },
              { label: "Detail", className: "muted" },
            ]}
            rows={rows.map((row) => ({
              key: row.key,
              sort: [row.primary, row.secondary, row.note],
              cells: [
                // A directory's name is its path, and a nameless identity's is its SID.
                <Link key="name" href={row.href} className="identifier" title={row.primary}>
                  {row.primary}
                </Link>,
                row.sid ? <Sid key="identifier" value={row.secondary} /> : <Identifier key="identifier" value={row.secondary} />,
                row.note || "—",
              ],
            }))}
          />
        </>
      )}
      {viewAll.length > 0 && (
        <p>
          {viewAll.map((link, index) => (
            <span key={link.href}>
              {index > 0 && " · "}
              <Link href={link.href}>{link.label}</Link>
            </span>
          ))}
        </p>
      )}
    </section>
  );
}

function totalHits(results: SearchResults): number {
  return (
    results.identities.length +
    results.servers.length +
    results.shares.length +
    results.directories.length
  );
}
