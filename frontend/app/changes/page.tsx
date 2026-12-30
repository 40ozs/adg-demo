import type { Metadata } from "next";
import type { JSX } from "react";
import Link from "next/link";

import { fetchChangeTimeline, fetchRuntime } from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import type { ChangeView } from "@/lib/contracts";
import { documentTitle, sectionTitle } from "@/lib/nav";
import { hrefWith } from "@/lib/paging";
import { fetchReportingClock } from "@/lib/reporting-clock";
import { classify } from "@/lib/state";
import { ReferenceNotice, StateMessage } from "@/components/Banners";
import { ChangeTimeline } from "@/components/Changes";
import { CollectionNotice } from "@/components/CollectionNotice";
import { ChangesList, type ScopeName } from "@/components/lists/ChangesList";
import { SignedOutNotice } from "@/components/SignedOutNotice";

const PATH = "/changes";

/**
 * One object's history is a different place from the feed, so it says so in the tab. The
 * title comes from the query alone, the same test the page uses: no read, and the object's
 * key never reaches browser history.
 */
export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<Metadata> {
  const params = await searchParams;
  const history = single(params.kind) !== undefined && single(params.key) !== undefined;
  return { title: history ? documentTitle("History") : sectionTitle("changes") };
}

/**
 * What changed, and whether any of it is a problem.
 *
 * The page is a timeline because that is the shape of the question — *since Friday* — and it
 * is filtered by default because the alternative is not a neutral choice. An unfiltered feed
 * over a real estate is mostly display names and renumbered ACEs, and a reader who has to
 * skim past four hundred of those to find one Deny removal will stop reading the page.
 *
 * So the default shows permission changes and the ones ADG could not classify, and the
 * **summary above it says how many were hidden**. That number is the whole of the honesty
 * here: without it, a clean page is indistinguishable from a page that is clean because of a
 * default — which is this product's own failure mode applied to its own interface.
 *
 * Two things this page deliberately does not do. It does not call a first sighting a
 * creation: an estate's first scan produces one per object, they are excluded from the
 * default view and counted in the summary. And it does not show `at` as the time a change
 * happened; `at` is when a collector looked, and every row carries the window instead
 * (ADR-0019).
 */
export default async function ChangesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const [viewer, params] = await Promise.all([currentViewer(), searchParams]);
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }

  const kind = single(params.kind);
  const key = single(params.key);
  if (kind !== undefined && key !== undefined) {
    return <ObjectHistory token={viewer.session.accessToken} kind={kind} objectKey={key} />;
  }

  const clock = await fetchReportingClock(fetchRuntime(), new Date());
  const scope = readScope(params);

  return (
    <>
      <h1>Changes</h1>
      <p className="muted">
        See what changed in the estate and whether those changes affected access. Every
        change is bounded by the observations either side of it, never dated to the
        scan that found it.
      </p>
      {clock.reference !== null && <ReferenceNotice reference={clock.reference} />}
      {scope.label !== null && (
        <p>
          Scope: {scope.label} · <Link href={PATH}>clear</Link>
        </p>
      )}
      <p className="muted">
        <Link href="/changes/compare">Compare two points in time</Link>
      </p>
      {await CollectionNotice({ token: viewer.session.accessToken })}
      <ChangesList clock={clock} scope={scope.scope} />
    </>
  );
}

function impactHref(change: ChangeView): string {
  return hrefWith("/changes/impact", { kind: change.kind, key: change.key, at: change.at });
}

/** One object's whole history, as transitions rather than as versions. */
async function ObjectHistory({
  token,
  kind,
  objectKey,
}: {
  token: string;
  kind: string;
  objectKey: string;
}): Promise<JSX.Element> {
  const result = await fetchChangeTimeline(token, { kind, key: objectKey });
  const state = classify(result, {
    isEmpty: (data) => data.changes.length === 0,
    subject: "changes",
  });
  return (
    <>
      <h1>History</h1>
      <p className="muted">
        <code>{objectKey}</code>
      </p>
      <p>
        <Link href={PATH}>Back to changes</Link>
      </p>
      {state.kind !== "ready" ? (
        <StateMessage state={state} />
      ) : state.data.changes.length === 0 ? (
        <div className="card">
          <h2>No transitions recorded</h2>
          <p>
            ADG holds this object and has never seen it change. Its first version is where
            the record begins, which is not a creation — nothing here says when it was made.
          </p>
        </div>
      ) : (
        <>
          {state.data.truncated && (
            <div className="banner banner-info" role="status">
              <p>
                Older versions exist beyond what was read. This history is correct about the
                changes it holds and incomplete about what came before them.
              </p>
            </div>
          )}
          <ChangeTimeline
            changes={state.data.changes}
            edits={state.data.edits}
            impactHref={impactHref}
            timelineHref={() => hrefWith(PATH, { kind, key: objectKey })}
          />
        </>
      )}
    </>
  );
}

interface Scope {
  scope: { name: ScopeName; key: string } | null;
  label: string | null;
}

/**
 * At most one scope, because the API accepts at most one.
 *
 * Two at once could mean their intersection or their union; the API refuses rather than
 * picking, so the page reads only the first one present in a fixed order rather than
 * sending both and rendering a 422 at the reader.
 */
function readScope(params: Record<string, string | string[] | undefined>): Scope {
  const names: readonly ScopeName[] = ["server", "share", "directory", "principal", "group"];
  for (const name of names) {
    const value = single(params[name])?.trim();
    if (value) {
      return {
        scope: { name, key: value },
        // The query parameter stays `principal`; the reader sees the UX-01 word.
        label: `${name === "principal" ? "identity" : name}: ${value}`,
      };
    }
  }
  return { scope: null, label: null };
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
