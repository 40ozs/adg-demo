import type { JSX } from "react";
import Link from "next/link";

import { Badge, type BadgeTone } from "enterprise-ui";
import { formatDataTime, relativeAge, type ReportingClock } from "@/lib/clock";
import type { LegacyTone } from "@/lib/status";

import type {
  FindingDetailView,
  RiskConfigurationView,
  RiskCoverageView,
  RiskRuleView,
} from "@/lib/contracts";
import {
  configurationNotice,
  confidenceWording,
  coverageNotice,
  evidenceKindWording,
  eventWording,
  hiddenByStatus,
  recurrenceNotice,
  ruleTallies,
  severityTiles,
  severityTone,
  subjectLabel,
} from "@/lib/risks";
import { directoryHref, shareHref } from "@/lib/resources";
import { principalHrefForKey } from "@/lib/identity";
import { hrefWith } from "@/lib/paging";

/**
 * Rendering a risk report so that an empty one cannot be mistaken for a clean estate.
 *
 * Every judgment on this page comes off the response — severity, confidence, whether a
 * finding reproduces. What this file chooses is *which caveats are impossible to miss*, and
 * there are three, each of which a reader would otherwise have to know to ask about:
 *
 * - **What the last pass covered.** Shown above the counts, always, including when it is
 *   reassuring. A caveat that appears only when things are bad teaches a reader to skip it.
 * - **What the configuration is hiding.** A disabled rule reports nothing, and that silence
 *   is a decision somebody made rather than a result.
 * - **What the filter is hiding.** The default view is open findings; the strip says how
 *   many resolved ones it is not showing.
 */

/** `severityTone`'s three tones, onto enterprise-ui's `Badge` -- still three, not five: a
 * badge is a glance, not a scale (`lib/risks.ts`). */
const BADGE_TONE: Record<LegacyTone, BadgeTone> = {
  bad: "danger",
  warn: "warning",
  ok: "success",
  neutral: "neutral",
  info: "info",
};

export function SeverityBadge({ severity }: { severity: string }): JSX.Element {
  return (
    <span title={`Severity: ${severity}`}>
      <Badge tone={BADGE_TONE[severityTone(severity)]}>{severity}</Badge>
    </span>
  );
}

/** The coverage caveat. Rendered in all three states, never only the bad ones. */
export function CoverageBanner({ coverage }: { coverage: RiskCoverageView }): JSX.Element {
  const notice = coverageNotice(coverage);
  const banner =
    notice.tone === "warning" ? "banner-warning" : notice.tone === "ok" ? "banner-info" : "banner-info";
  return (
    <details className={`banner banner-compact ${banner}`} role="status">
      <summary>
        <h2>{notice.headline}</h2>
        <span className="muted"> — why, and what this means</span>
      </summary>
      <p>{notice.explanation}</p>
      {coverage.rules_skipped.length > 0 && (
        <p>
          Rules that did not run: {coverage.rules_skipped.join(", ")}. Anything they would
          have found is not here.
        </p>
      )}
    </details>
  );
}

/**
 * Severity counts, the rule tally, and what is not being shown.
 *
 * Every severity appears, zeros included. A tile list that omitted the empty ones would
 * make a report with no critical findings look like a report that has no critical category.
 */
export function RiskSummaryStrip({
  severityCounts,
  ruleCounts,
  statusCounts,
  shownStatuses,
  configuration,
  rules,
}: {
  severityCounts: Record<string, number>;
  ruleCounts: Record<string, number>;
  statusCounts: Record<string, number>;
  /** The statuses the list shows; omitted when the list says what its own filter hides (the client list does). */
  shownStatuses?: string[];
  configuration: RiskConfigurationView;
  rules: RiskRuleView[];
}): JSX.Element {
  const hidden = shownStatuses === undefined ? 0 : hiddenByStatus(statusCounts, shownStatuses);
  const configured = configurationNotice(configuration);
  const tallies = ruleTallies(ruleCounts, rules);
  return (
    <section className="summary-strip" aria-label="Summary">
      <h2 className="visually-hidden">Findings</h2>
      {/* role="list": Safari drops list semantics from a list with list-style: none. */}
      <ul className="filter-strip" role="list" aria-label="Severity counts">
        {severityTiles(severityCounts).map((tile) => (
          <li key={tile.severity}>
            <Badge tone={BADGE_TONE[tile.tone]}>{tile.severity}</Badge>{" "}
            <strong>{tile.count}</strong>
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <p className="muted" role="status">
          {hidden} finding(s) are not shown because of the status filter in use. A finding
          that was true in March is a fact about March; resolved ones are kept, never deleted.
        </p>
      )}
      {tallies.length > 0 && (
        <details>
          <summary>By rule</summary>
          <ul>
            {tallies.map((tally) => (
              <li key={tally.ruleId}>
                {tally.title} — <strong>{tally.count}</strong>{" "}
                <span className="muted">({tally.ruleId})</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {configured !== null && (
        <p className="verdict-note" role="status">
          {configured}
        </p>
      )}
    </section>
  );
}

/**
 * A finding's own page (`/risks/finding/<key>`): the whole records, the timeline, and what to do about it.
 *
 * Order: the fact strip (severity, confidence, status, first seen and last confirmed at the data clock), the subject
 * with links to the thing it is about, why it needs attention and the next permitted step (Investigate access, when
 * the evidence names both a principal and a resource), what it was matched on, whether it still re-derives, history,
 * what to do, and technical details last.
 *
 * `evidence` is the records themselves and not a rendering of them. "Everyone → Modify" is a sentence; it cannot be
 * rebuilt into facts, and an auditor asked to accept a finding on a sentence is being asked to accept ADG's word for
 * it. The whole records can be re-derived, and `reproduces` says that they were.
 */
export function FindingDetail({
  detail,
  clock,
}: {
  detail: FindingDetailView;
  clock: ReportingClock;
}): JSX.Element {
  const { finding, rule } = detail;
  const recurrence = recurrenceNotice(finding);
  const { resource_key: resource, share_key: share, principal_key: principal } = finding.subject;
  return (
    <article className="record" aria-label="Evidence">
      <h1>{finding.title}</h1>
      <ul className="filter-strip" role="list" aria-label="Facts">
        <li>
          Severity <SeverityBadge severity={finding.severity} />
        </li>
        <li title={confidenceWording(finding.confidence)}>Confidence {finding.confidence}</li>
        <li>
          Status {finding.status === "resolved" ? <Badge tone="neutral">resolved</Badge> : "open"}
        </li>
        <li>
          First seen {formatDataTime(finding.first_detected_at)}
          {relativeAge(finding.first_detected_at, clock) !== null && (
            <span className="muted"> ({relativeAge(finding.first_detected_at, clock)})</span>
          )}
        </li>
        <li>
          Last confirmed {formatDataTime(finding.last_evaluated_at)}
          {relativeAge(finding.last_evaluated_at, clock) !== null && (
            <span className="muted"> ({relativeAge(finding.last_evaluated_at, clock)})</span>
          )}
        </li>
      </ul>

      <section className="card" aria-label="Subject">
        <h2>What it is about</h2>
        <p>
          <code>{subjectLabel(finding)}</code>
          {resource !== null && (
            <>
              {" "}
              · <Link href={directoryHref(resource)}>Open this directory</Link>
            </>
          )}
          {resource === null && share !== null && (
            <>
              {" "}
              · <Link href={shareHref(share)}>Open this share</Link>
            </>
          )}
          {principal !== null && (
            <>
              {" "}
              · <Link href={principalHrefForKey(principal)}>Open this identity</Link>
            </>
          )}
        </p>
      </section>

      <section className="card" aria-label="Why this needs attention">
        <h2>Why this needs attention</h2>
        <p>{rule.detects}</p>
        <p className="verdict-note">{rule.matters_because}</p>
        <p className="muted">{confidenceWording(finding.confidence)}</p>
        {finding.qualifiers.length > 0 && (
          <ul className="muted">
            {finding.qualifiers.map((qualifier) => (
              <li key={qualifier}>{qualifier}</li>
            ))}
          </ul>
        )}
        {recurrence !== null && (
          <div className="banner banner-info" role="status">
            <p>{recurrence}</p>
          </div>
        )}
        {principal !== null && resource !== null && (
          <p>
            <Link
              className="button"
              href={hrefWith("/access/investigate", { principal, resource })}
            >
              Investigate access
            </Link>
          </p>
        )}
      </section>

      <h2>What it was matched on</h2>
      <p className="muted">
        The stored records themselves, not a summary of them — which is what makes this
        checkable rather than something to be taken on trust.
      </p>
      {detail.evidence.map((item) => (
        <details key={`${item.kind}:${item.key}`} className="acl-group">
          <summary>
            {evidenceKindWording(item.kind)} — <code>{item.key}</code>
          </summary>
          <dl>
            {Object.entries(item.record).map(([field, value]) => (
              <div key={field}>
                <dt>{field}</dt>
                <dd>
                  <code>{renderValue(value)}</code>
                </dd>
              </div>
            ))}
          </dl>
        </details>
      ))}

      <h2>Whether it still re-derives</h2>
      <p className={detail.reproduces ? "status-ok" : "status-warn"}>
        {detail.reproduction_note}
      </p>

      <h2>History</h2>
      <ol className="acl-group">
        {detail.events.map((item) => (
          <li key={`${item.event_type}:${item.occurred_at}`}>
            <strong>{eventWording(item.event_type)}</strong>{" "}
            <span className="muted">{formatDataTime(item.occurred_at)}</span>
            {item.severity !== null && <> · {item.severity}</>}
          </li>
        ))}
      </ol>

      <h2>What to do about it</h2>
      <p>{rule.remediation.summary}</p>
      <ol>
        {rule.remediation.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {rule.remediation.caution !== null && (
        <div className="banner banner-warning" role="status">
          <h2>Before you change anything</h2>
          <p>{rule.remediation.caution}</p>
        </div>
      )}

      <details className="card">
        <summary>Technical details</summary>
        <dl>
          <div>
            <dt>Finding key</dt>
            <dd>
              <code>{finding.key}</code>
            </dd>
          </div>
          <div>
            <dt>Rule</dt>
            <dd>
              <code>
                {rule.rule_id}@{rule.version}
              </code>
            </dd>
          </div>
          <div>
            <dt>Evidence digest</dt>
            <dd>
              <code>{finding.evidence_digest}</code>
            </dd>
          </div>
        </dl>
      </details>
    </article>
  );
}

/** A stored value, rendered without pretending to interpret it. */
function renderValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "—";
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}
