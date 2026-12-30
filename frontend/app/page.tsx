import type { Metadata } from "next";
import { Suspense, use, type JSX } from "react";
import Link from "next/link";

import type { ApiResult } from "@/lib/api/client";
import type {
  ChangeSummaryResponse,
  ChangesResponse,
  CollectionStatus,
  QueueResponse,
  RiskRulesResponse,
  RiskSummaryResponse,
  RuntimeInfo,
} from "@/lib/contracts";

import {
  fetchAuthConfig,
  fetchChangeSummary,
  fetchChanges,
  fetchCollectionStatus,
  fetchReviewerQueue,
  fetchRiskRules,
  fetchRiskSummary,
  fetchRuntime,
} from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import { developmentSignInAvailable } from "@/lib/auth/development";
import { RoleAdviceBanner } from "@/components/Banners";
import {
  CoverageWarning,
  DataHealth,
  NeedsAttention,
  RecentChanges,
  Reviews,
  SeverityTiles,
} from "@/components/Overview";
import { RecentlyViewed } from "@/components/RecentlyViewed";
import { DemoLanding } from "@/components/DemoLanding";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { sectionTitle, visibleNavItems } from "@/lib/nav";
import { recentOwner } from "@/lib/recent-owner";
import { dataClockText, fetchReportingClock, windowEnding, type ReportingClock } from "@/lib/reporting-clock";

import styles from "@/components/overview.module.css";

export const metadata: Metadata = { title: sectionTitle("overview") };

/** The change window the Overview counts, in days: the Changes page's own default. */
const CHANGE_DAYS = 7;

/** Recent changes fetched for the section; pairs of one ACL edit collapse into one line. */
const CHANGE_FEED_LIMIT = 6;

/**
 * Overview: what needs attention, what changed, what is waiting, and whether to trust it.
 *
 * An operational starting point rather than a dashboard (ADG-UX-06). Each section is a few
 * counts the API returned, the caveat that decides how to read them, and a link to the
 * records behind them. A section the account cannot open is not rendered, so nothing here
 * is an empty card standing in for a missing role.
 *
 * Order, as in CSW: the title and one data-date line, one coverage warning when collection or evaluation is
 * incomplete (it links to the Data health section lower on the page), the number tiles, "Needs attention", then
 * the other sections. A dashboard that opens with "0 critical findings" over a failed scan says the one sentence
 * this product must never say, so the warning sits above every count it qualifies.
 */
export default async function OverviewPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; detail?: string }>;
}) {
  const [viewer, params] = await Promise.all([currentViewer(), searchParams]);
  if (viewer.status !== "signed-in" && viewer.status !== "anonymous") {
    // A public demo opens with one action; every other deployment keeps the plain sign-in notice.
    if (viewer.status === "signed-out") {
      const auth = await fetchAuthConfig();
      if (auth.ok && developmentSignInAvailable(auth.data) && auth.data.visitor_account) {
        const visitor = auth.data.visitor_account;
        return <DemoLanding account={visitor} others={auth.data.development_accounts.some((name) => name !== visitor)} />;
      }
    }
    return (
      <>
        <h1>Overview</h1>
        {params.error && (
          <div className="banner banner-error" role="alert">
            <h2>Sign-in did not complete</h2>
            <p>You are not signed in. Use Sign in to try again.</p>
            <p className="muted">
              {/* The address is writable by anyone, and the text may be ADG's or the provider's: shown as unverified. */}
              Details from the sign-in attempt (not verified): {params.detail ?? "none."}
            </p>
            <p className="muted">
              If it keeps failing, give an administrator this reference: <code>{params.error}</code>
            </p>
          </div>
        )}
        <SignedOutNotice viewer={viewer} noun="the overview" />
      </>
    );
  }

  // An anonymous visitor has no token: the API answers the Overview's reads from its own
  // allowlist (D-ADG-10B) and refuses everything else with the usual 401.
  const anonymous = viewer.status === "anonymous";
  const token = viewer.status === "signed-in" ? viewer.session.accessToken : null;
  const held = new Set(viewer.principal.capabilities);
  const can = (capability: string) => held.has(capability);
  // Independent reads, all started here, in parallel; a section the account cannot open is
  // never requested. Each section waits for its own reads only (ADG-UX-PERF-01), so one slow
  // summary holds back its own section rather than the whole page.
  const status = fetchCollectionStatus(token);
  const runtime = fetchRuntime();
  const risk = can("risks:read") ? fetchRiskSummary(token) : null;
  const rules = can("risks:read") ? fetchRiskRules(token) : null;
  const queue = token !== null && can("governance:read") ? fetchReviewerQueue(token) : null;
  // The change window ends at a demo's declared clock (EBM PR-02). Known from `/runtime`,
  // which the shell is already waiting for, so in production this adds no read and no wait.
  const clock = await fetchReportingClock(runtime, new Date());
  const changes = can("changes:read") ? changeReads(token, clock) : null;
  const dataDate = dataClockText(clock);

  const health = { status, risk, runtime, canOpenCollectors: can("collectors:read") };
  const sections = visibleNavItems(viewer.principal.capabilities).filter(
    (item) => item.id !== "overview",
  );

  return (
    <div className="overview">
      <h1>Overview</h1>
      {dataDate !== null && <p className="muted">{dataDate}</p>}

      <RoleAdviceBanner principal={viewer.principal} />

      <Suspense fallback={null}>
        <CoverageSlot status={status} risk={risk} />
      </Suspense>

      {risk !== null && (
        <Suspense fallback={null}>
          <TilesSlot risk={risk} />
        </Suspense>
      )}

      {risk !== null && rules !== null && (
        <Suspense fallback={<Pending id="attention" title="Needs attention" what="findings" />}>
          <AttentionSlot risk={risk} rules={rules} />
        </Suspense>
      )}

      {(changes !== null || queue !== null) && (
        <div className={styles.pair}>
          {changes !== null && (
            <Suspense fallback={<Pending id="changes" title="Recent changes" what="changes" />}>
              <ChangesSlot {...changes} status={status} />
            </Suspense>
          )}
          {queue !== null && (
            <Suspense fallback={<Pending id="reviews" title="Reviews" what="your review queue" />}>
              <ReviewsSlot queue={queue} />
            </Suspense>
          )}
        </div>
      )}

      <Suspense fallback={<Pending id="health" title="Data health" what="collection status" />}>
        <HealthSlot {...health} />
      </Suspense>

      {/* Personal, filled from this tab's storage after hydration: outside every Suspense slot,
          and below them, so it neither waits for nor shifts the operational sections. */}
      {!anonymous && (can("identities:read") || can("resources:read")) && (
        <RecentlyViewed
          owner={recentOwner(viewer.principal.subject)}
          capabilities={viewer.principal.capabilities}
        />
      )}

      {anonymous ? (
        <div className="card">
          <h2>Where to start</h2>
          <p>
            You are viewing the demonstration estate without an account, read-only.{" "}
            Sign in from the header to open findings, changes, identities and the other
            sections.
          </p>
        </div>
      ) : (
        <div className="card">
          <h2>Where to start</h2>
          <p className="muted">
            Sections this account can open. Anything missing here needs a role an
            administrator assigns.
          </p>
          <dl className="facts">
            {sections.map((item) => (
              <div key={item.id} style={{ display: "contents" }}>
                <dt>
                  <Link href={item.href}>{item.label}</Link>
                </dt>
                <dd>{item.description}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      <div className="card">
        <h2>What ADG will not do</h2>
        <p>
          ADG is read-only. It never writes an ACL, never changes a group, and never deletes
          data on a target system. Remediation is a reserved capability that no role grants.
        </p>
      </div>
    </div>
  );
}

type Read<T> = Promise<ApiResult<T>>;

/** The Overview's two change reads, over the same window. */
function changeReads(token: string | null, clock: ReportingClock) {
  const window = windowEnding(clock.now, CHANGE_DAYS);
  return {
    reference: clock.reference,
    summary: fetchChangeSummary(token, window),
    feed: fetchChanges(token, { ...window, limit: CHANGE_FEED_LIMIT }),
  };
}

/*
 * Each slot reads its own promises with `use`, inside its own Suspense boundary: the server
 * streams the rest of the page and fills a slot in when its reads settle. A failure or a
 * timeout is an ApiResult like any other, so it lands in the section's own state message.
 */

function CoverageSlot({
  status,
  risk,
}: {
  status: Read<CollectionStatus>;
  risk: Read<RiskSummaryResponse> | null;
}): JSX.Element | null {
  return <CoverageWarning status={use(status)} risk={risk === null ? null : use(risk)} />;
}

function TilesSlot({ risk }: { risk: Read<RiskSummaryResponse> }): JSX.Element | null {
  return <SeverityTiles result={use(risk)} />;
}

function HealthSlot({
  status,
  risk,
  runtime,
  canOpenCollectors,
}: {
  status: Read<CollectionStatus>;
  risk: Read<RiskSummaryResponse> | null;
  runtime: Read<RuntimeInfo>;
  canOpenCollectors: boolean;
}): JSX.Element | null {
  const statusResult = use(status);
  const riskResult = risk === null ? null : use(risk);
  const runtimeResult = use(runtime);
  return (
    <DataHealth
      status={statusResult}
      risk={riskResult?.ok ? riskResult.data : null}
      runtime={runtimeResult.ok ? runtimeResult.data : null}
      canOpenCollectors={canOpenCollectors}
    />
  );
}

function AttentionSlot({
  risk,
  rules,
}: {
  risk: Read<RiskSummaryResponse>;
  rules: Read<RiskRulesResponse>;
}): JSX.Element {
  const riskResult = use(risk);
  const rulesResult = use(rules);
  return <NeedsAttention result={riskResult} rules={rulesResult.ok ? rulesResult.data.rules : []} />;
}

function ChangesSlot({
  reference,
  summary,
  feed,
  status,
}: {
  reference: string | null;
  summary: Read<ChangeSummaryResponse>;
  feed: Read<ChangesResponse>;
  status: Read<CollectionStatus>;
}): JSX.Element {
  const summaryResult = use(summary);
  const feedResult = use(feed);
  // An empty window is worded against collection, so this section also waits for it.
  const statusResult = use(status);
  return (
    <RecentChanges
      summary={summaryResult}
      feed={feedResult}
      collection={statusResult.ok ? statusResult.data : null}
      days={CHANGE_DAYS}
      reference={reference}
    />
  );
}

function ReviewsSlot({ queue }: { queue: Read<QueueResponse> }): JSX.Element {
  return <Reviews result={use(queue)} />;
}

/**
 * A section whose reads have not settled: its heading, so the region is already named, and a
 * sentence that says loading in words. No number, and nothing that could be read as empty.
 */
function Pending({ id, title, what }: { id: string; title: string; what: string }): JSX.Element {
  return (
    <section className="card" aria-labelledby={`overview-${id}-pending`} aria-busy="true">
      <h2 id={`overview-${id}-pending`}>{title}</h2>
      <p className="muted">Loading {what}…</p>
    </section>
  );
}
