import type { JSX } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";

import { fetchRiskRules, fetchRiskSummary, fetchRuntime } from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import type { RiskRuleView } from "@/lib/contracts";
import { isExhaustive } from "@/lib/coverage";
import { collectionStatusOutsideDemo } from "@/lib/collection-notice";
import { fetchReportingClock } from "@/lib/reporting-clock";
import { CoverageCaveat, StateMessage } from "@/components/Banners";
import { RiskCoverageLine, RiskTotalsReading } from "@/components/Coverage";
import { CoverageBanner, RiskSummaryStrip } from "@/components/Risks";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { FindingsList } from "@/components/lists/FindingsList";
import { ageCaveat, classify, unreadCaveat } from "@/lib/state";
import { findingHref } from "@/lib/table/legacy-links";

/**
 * Findings (route `/risks`): what the rules found, and everything needed to read it honestly.
 *
 * The server renders the frame: who may read it, the coverage banner, the severity counts and the collection line.
 * The list itself is a client component over the GET-only proxy (`components/lists/FindingsList`): the server
 * filters, searches and sorts the complete authorized set, and the list state (filters, search, sort, page) is in
 * the URL fragment. Three things above the table keep an empty report from reading as a clean estate:
 *
 * - **What the last evaluation covered**, shown always, including when it is good news.
 * - **What the configuration is hiding**: a disabled rule reports nothing, and no resource being marked sensitive
 *   means the sensitive-resource rule reports nothing either.
 * - **What the filter is hiding**: the number of findings the status filter excluded.
 *
 * A finding's evidence is its own page (`/risks/finding/<key>`), so it is linkable, and returning restores the list.
 * The old `?finding=<key>` link still works: it is sent to that page.
 */
export default async function RisksPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const [viewer, params] = await Promise.all([currentViewer(), searchParams]);
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }

  const legacyFinding = single(params.finding);
  if (legacyFinding !== undefined && legacyFinding !== "") {
    redirect(findingHref(legacyFinding));
  }

  const token = viewer.session.accessToken;
  const place = single(params.place);
  const principal = single(params.principal);

  const [summary, rules, clock, collection] = await Promise.all([
    fetchRiskSummary(token),
    fetchRiskRules(token),
    // The data clock for the ages in the table: never the browser's or this server's own time.
    fetchReportingClock(fetchRuntime(), new Date()),
    collectionStatusOutsideDemo(token),
  ]);
  const state = classify(rules, { isEmpty: () => false, subject: "findings" });
  const catalog: RiskRuleView[] = rules.ok ? rules.data.rules : [];

  return (
    <>
      <h1>Findings</h1>
      <p className="muted">
        Findings show conditions ADG detected in the collected access data, along with the
        evidence behind each result. Each one is a named rule that matched; nothing here is a
        score, and severities are never added up.
      </p>

      {/* How the counts may be read (ADG-DEMO-03): evaluation *and* collection. A server
          older than that sends no interpretation, and the evaluation-only banner stands. */}
      {summary.ok &&
        (summary.data.interpretation ? (
          <RiskTotalsReading summary={summary.data} />
        ) : (
          <CoverageBanner coverage={summary.data.coverage} />
        ))}

      {/* The API's verdict on collection is already in the reading above; only its age, or that it could not be read, is added. */}
      <CoverageCaveat caveat={ageCaveat(collection?.ok ? collection.data : null) ?? unreadCaveat(collection)} />

      {summary.ok && (
        <RiskSummaryStrip
          severityCounts={summary.data.severity_counts}
          ruleCounts={summary.data.rule_counts}
          statusCounts={summary.data.status_counts}
          configuration={summary.data.configuration}
          rules={catalog}
        />
      )}

      {(place !== undefined || principal !== undefined) && (
        <p className="filter-strip">
          Scope: {place !== undefined && <code>{place}</code>}
          {principal !== undefined && <code>{principal}</code>} · <Link href="/risks">clear</Link>
        </p>
      )}

      {state.kind !== "ready" ? (
        <StateMessage state={state} />
      ) : (
        <FindingsList rules={catalog} clock={clock} place={place} principal={principal} />
      )}

      {summary.ok && summary.data.collection && (
        <RiskCoverageLine
          collection={summary.data.collection}
          exhaustive={isExhaustive(summary.data)}
        />
      )}

      <p className="muted">
        <Link href="/risks/alerts">Alerts and watches</Link>
      </p>
    </>
  );
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
