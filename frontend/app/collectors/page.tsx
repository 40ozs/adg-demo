import type { JSX } from "react";

import { fetchCollectionOperations, fetchRuntime } from "@/lib/api/adg";
import { ageSentence } from "@/lib/collection-age";
import { collectionStatusOutsideDemo } from "@/lib/collection-notice";
import { fetchReportingClock } from "@/lib/reporting-clock";
import { currentViewer } from "@/lib/auth/current";
import { CoverageCaveat, StateMessage } from "@/components/Banners";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { ErrorGroupsList } from "@/components/lists/ErrorGroupsList";
import { ScanRunsList } from "@/components/lists/ScanRunsList";
import { SortableTable, type SortableRow } from "@/components/SortableTable";
import { classify, unreadCaveat } from "@/lib/state";
import type { ReportingClock } from "@/lib/clock";
import { rankOf } from "@/lib/sort-orders";
import type { RunOutcome, ScopeOperations } from "@/lib/contracts";
import {
  completenessTone,
  countRows,
  coverageSentence,
  delivery,
  formatUtc,
  isAlarming,
  scopeSentence,
  tallyScopes,
} from "@/lib/operations";

/**
 * Collectors — the operator page.
 *
 * Every empty table in ADG points here, and this page answers the question that makes an
 * empty table safe to read: *did anything actually look, and what could it not see?*
 *
 * Four panels, in the order an operator needs them:
 *
 * 1. **Coverage** — how many scopes are complete, out of how many.
 * 2. **Scopes** — one row per collector and target, each carrying the last success *and*
 *    the last failure. Those are two facts. A page showing only the latest run says
 *    "failed" and hides that yesterday's data is still on screen; one showing only the last
 *    success hides that it is stale. Both, always.
 * 3. **What is stored** — object counts. A collector that ran cleanly and wrote nothing
 *    reports `succeeded` everywhere else in the product; a count of zero is the only place
 *    it shows.
 * 4. **Errors** — grouped by code, widespread first. Twelve `access_denied` on one share is
 *    a permission on that share; twelve across twelve servers is the service account.
 *
 * The run history stays at the bottom: it is the audit trail, not the summary.
 *
 * Nothing here computes a verdict. `completeness`, `note`, `shortfall`, `stale_success` and
 * `health` all arrive from `/api/v1/collection/operations`; `lib/operations.ts` holds the
 * presentation decisions; this file renders.
 */
export default async function CollectorsPage() {
  const viewer = await currentViewer();
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }

  const token = viewer.session.accessToken;
  const [operations, status] = await Promise.all([fetchCollectionOperations(token), collectionStatusOutsideDemo(token)]);

  if (!operations.ok) {
    return (
      <>
        <h1>Collectors</h1>
        <StateMessage
          state={classify(operations, { isEmpty: () => false, subject: "collector status" })}
        />
      </>
    );
  }

  const report = operations.data;
  // One instant for every row on the page. Two rows computed from two different "now"s can
  // disagree by a minute and read as a bug.
  const clock = await fetchReportingClock(fetchRuntime(), new Date());
  const tally = tallyScopes(report.scopes);
  // The API calls an old success healthy; the web tier's age (not in a demo) says otherwise, and "current" gives way to it.
  const age = status?.ok ? status.data.age : undefined;
  const oldHealthy = age !== undefined && report.health === "healthy";

  return (
    <>
      <h1>Collectors</h1>
      <p className="muted">What each collection scope last read, whether it completed, and what is unobserved.</p>

      <div
        className={
          report.health === "failed"
            ? "banner banner-error"
            : isAlarming(report) || oldHealthy
              ? "banner banner-warning"
              : "banner banner-info"
        }
        role={isAlarming(report) || oldHealthy ? "alert" : "status"}
      >
        <h2>
          Collection: <span className="visually-hidden">status </span>
          {oldHealthy ? "old" : report.health.replace("_", " ")}
        </h2>
        {oldHealthy ? (
          <>
            <p>{ageSentence(age)}</p>
            {/* "All N are current" is the one coverage sentence that cannot stand beside the age. */}
            {tally.complete !== tally.total && <p>{coverageSentence(tally)}</p>}
          </>
        ) : (
          <>
            <p>{coverageSentence(tally)}</p>
            <p className="muted">{report.summary}</p>
            {age !== undefined && <p>{ageSentence(age)}</p>}
          </>
        )}
      </div>

      <CoverageCaveat caveat={unreadCaveat(status)} />

      {report.notes.length > 0 && (
        <div className="card">
          <h2>What needs attention</h2>
          <ul>
            {report.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </div>
      )}

      <h2>Collection scopes</h2>
      {report.scopes.length === 0 ? (
        <p className="muted">
          No collector has ever reported. Every list in ADG is empty because nothing ran, not
          because nothing is there.
        </p>
      ) : (
        <SortableTable
      id="collector-coverage"
          ownsPage
          caption={
            <>
              One row per collector and target. A collector kind that scans four servers
              appears four times, and a failure on one of them is not hidden by a success on
              another.
            </>
          }
          columns={[
            { label: "Scope" },
            { label: "Completeness", type: "number" },
            { label: "Last successful scan", type: "date" },
            { label: "Last failed scan", type: "date" },
            { label: "Delivered", type: "number", className: "muted" },
          ]}
          rows={report.scopes.map((scope) => scopeRow(scope, clock))}
        />
      )}

      <h2>What is stored</h2>
      <SortableTable
        id="collector-stored-counts"
        caption={
          <>
            What the collectors actually wrote. A run that succeeded and stored nothing reports success everywhere else
            in ADG; this is where it shows.
          </>
        }
        columns={[{ label: "Object" }, { label: "Stored", type: "number" }, { label: "Note", className: "muted" }]}
        rows={countRows(report.counts).map((row) => ({
          key: row.key,
          sort: [row.label, row.value, row.concern],
          cells: [row.label, <span key="v" className={row.concern ? "status-warn" : undefined}>{row.value}</span>, row.concern ?? "—"],
        }))}
      />

      <h2>Reported errors</h2>
      {(report.errors_page.total ?? report.errors.length) === 0 ? (
        <p className="muted">
          No collector reported a failure. That is not the same as complete coverage — a
          scope that has never run reports nothing at all.
        </p>
      ) : (
        <>
          <p className="muted">
            {report.total_errors} reported failure(s), grouped by code. The same failure on many targets
            (&quot;widespread&quot;) is rarely a problem with one object. The server orders and pages every code.
          </p>
          <p className="muted">
            A code such as <code>access_denied</code> is a collector that could not read something. It makes the evidence
            incomplete; it is not a finding about anyone&apos;s access, and what it could not read is unknown, not empty.
          </p>
          <ErrorGroupsList />
        </>
      )}

      <h2>Run history</h2>
      <p className="muted">
        Every run, newest first. The server orders the whole history by any column; the scope table above is the
        summary, this is the audit trail.
      </p>
      <ScanRunsList />
    </>
  );
}

function scopeRow(scope: ScopeOperations, clock: ReportingClock): SortableRow {
  const tone = completenessTone(scope.completeness);
  return {
    key: `${scope.collector}|${scope.target ?? ""}`,
    sort: [
      scope.label,
      rankOf("completeness", scope.completeness),
      ranAt(scope.last_success),
      ranAt(scope.last_failure),
      scope.latest.observations_applied,
    ],
    cells: [
      <>
        {scope.label}
        <div className="ace-notes muted">{scopeSentence(scope, clock)}</div>
      </>,
      <>
        <span className={tone.className}>{tone.label}</span>
        {scope.latest.shortfall && (
          <div className="ace-notes status-warn">{scope.latest.shortfall}</div>
        )}
      </>,
      <>
        <RunCell run={scope.last_success} absent="never" />
        {scope.stale_success && (
          <div className="ace-notes status-warn">
            Not the latest attempt — the data on screen is from this run.
          </div>
        )}
      </>,
      <RunCell key="failure" run={scope.last_failure} absent="none" />,
      delivery(scope.latest),
    ],
  };
}

/** The instant a run cell shows, as its sort value. */
function ranAt(run: RunOutcome | null): string | null {
  return run === null ? null : (run.completed_at ?? run.started_at);
}

/**
 * One run in a cell, or the word for its absence.
 *
 * "never" and "none" are different absences and are worded differently on purpose: a scope
 * that has never succeeded is the worst state on this page, and one that has never failed
 * is the best.
 */
function RunCell({ run, absent }: { run: RunOutcome | null; absent: string }): JSX.Element {
  if (run === null) {
    return <span className={absent === "never" ? "status-bad" : "muted"}>{absent}</span>;
  }
  return (
    <>
      {formatUtc(run.completed_at ?? run.started_at)}
      <div className="ace-notes muted">
        {run.collector_host} · {run.status}
        {run.error_count > 0 && ` · ${run.error_count} error(s)`}
      </div>
    </>
  );
}
