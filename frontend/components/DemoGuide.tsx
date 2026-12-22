import type { JSX, ReactNode } from "react";
import Link from "next/link";

import type {
  DemoComparison,
  DemoGeneration,
  DemoInvestigation,
  DemoOverview,
  DemoPolicyEntry,
  DemoScenario,
} from "@/lib/contracts";
import { DataTable } from "enterprise-ui";

import { CrossAppLink } from "@/components/CrossAppLink";
import { resolveCrossAppLink } from "@/lib/cross-app/resolver";
import type { EbmEntityReference } from "@/lib/ebm-contracts.generated";
import { explainHref } from "@/lib/explanation";
import { principalHrefForKey } from "@/lib/identity";
import { investigateHref, SECTION } from "@/lib/investigation";
import { hrefWith } from "@/lib/paging";
import { directoryHref } from "@/lib/resources";

/**
 * P15: never a real cross-app navigation while ADG and OGWA pin different Synthetic
 * Enterprise projections -- `resolveCrossAppLink` refuses before this is ever called. Kept
 * separate and documented rather than a live OGWA route because wiring an actual cross-app
 * destination is OGWA's own frontend's concern, not this disposition's.
 */
function illustrativeOgwaHref(canonicalId: string): string {
  return `/cross-app/ogwa/${encodeURIComponent(canonicalId)}`;
}

/**
 * The demo guide's parts. Every link points into the real application — the directory page,
 * the principal page, the access explanation — so a scenario is something to inspect with
 * ADG itself, not a description of what ADG would show. Nothing here is a fixture: the
 * scenarios, generations and policy all come from `GET /api/v1/demo`.
 */

export function DemoScenarioList({
  scenarios,
  crossAppRefs,
}: {
  scenarios: DemoScenario[];
  /** P15: `GET /api/v1/demo/scenarios`' entity references, indexed by sid. Omitted entirely
   * by a caller that has not fetched them (or whose server does not offer that route) -- the
   * scenario list renders exactly as before, with no cross-app link at all. */
  crossAppRefs?: ReadonlyMap<string, EbmEntityReference>;
}): JSX.Element {
  if (scenarios.length === 0) {
    return <p className="muted">This dataset defines no guided scenarios.</p>;
  }
  // The refusals here are all the same deployment-wide projection fact, so state it once above the
  // list rather than under all ~40 subjects. Computed from the real decisions, never assumed: if
  // the refusals ever disagree, no reason is shared and each one is spelled out in full again.
  const tally = new Map<string, number>();
  for (const reference of crossAppRefs?.values() ?? []) {
    const decision = resolveCrossAppLink(reference, "ogwa", illustrativeOgwaHref);
    if (!decision.enabled) tally.set(decision.reason, (tally.get(decision.reason) ?? 0) + 1);
  }
  // Lift only the reason that actually repeats. Any other refusal is still spelled out in full
  // beside its own row, so a minority reason can never be absorbed into the lifted one.
  const [commonest] = [...tally.entries()].sort((a, b) => b[1] - a[1]);
  const sharedReason = commonest && commonest[1] > 1 ? commonest[0] : undefined;
  const sharedReasonId = "demo-cross-app-reason";
  return (
    <>
      {sharedReason !== undefined && (
        <p className="muted" id={sharedReasonId}>
          Cross-application links to OGWA are not available: {sharedReason}
        </p>
      )}
    <ol className="demo-scenarios">
      {scenarios.map((scenario) => (
        <li key={scenario.key} className="card demo-scenario" aria-label={`Scenario ${scenario.key}`}>
          <h3>
            <span className="demo-scenario-key">{scenario.key}</span> {scenario.title}
          </h3>
          <p>{scenario.summary}</p>
          <p>
            Folder: <Link href={directoryHref(scenario.resource)}>{scenario.resource}</Link>
            {scenario.related_resources.map((related) => (
              <span key={related}>
                {" · "}
                <Link href={directoryHref(related)}>{related}</Link>
              </span>
            ))}
          </p>
          {scenario.subjects.length > 0 && (
            <ul className="demo-scenario-subjects">
              {scenario.subjects.map((subject) => (
                <li key={subject.sid}>
                  <Link href={principalHrefForKey(subject.sid)}>{subject.name}</Link>{" "}
                  <span className="muted">({subject.kind})</span>
                  {subject.kind === "person" && (
                    <>
                      {" — "}
                      <Link href={explainHref(subject.sid, scenario.resource)}>
                        explain their access to this folder
                      </Link>
                      {" · "}
                      <Link href={investigateHref(subject.sid, scenario.resource)}>
                        investigate it step by step
                      </Link>
                    </>
                  )}
                  {crossAppRefs?.get(subject.sid) && (
                    <>
                      {" · "}
                      <CrossAppLink
                        reference={crossAppRefs.get(subject.sid)!}
                        destination="ogwa"
                        buildHref={illustrativeOgwaHref}
                        sharedReason={sharedReason}
                        sharedReasonId={sharedReasonId}
                      />
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ol>
    </>
  );
}

/**
 * The reviewer's five minutes, in order. Each step names the section of the investigation
 * page it is about and links straight to it, so the walkthrough and the page cannot drift
 * into describing different screens.
 */
export const WALKTHROUGH: readonly { step: string; section: string | null }[] = [
  { step: "Open the seeded investigation with “Investigate access” above.", section: null },
  { step: "Read the access question at the top of the page.", section: SECTION.question },
  {
    step: "Inspect what ADG evaluated: the effective access, its certainty, and both ACLs.",
    section: SECTION.observed,
  },
  {
    step: "Read the route that carries the access on each ACL — direct entry or group membership, explicit or inherited.",
    section: SECTION.routes,
  },
  {
    step: "Open “Evidence for hop …” under any hop: which collector observed it, in which scan, and when.",
    section: SECTION.routes,
  },
  {
    step: "Inspect what ADG could not confirm, and whether it affects the conclusion.",
    section: SECTION.openQuestions,
  },
  { step: "Read the investigation summary: seven questions, seven answers.", section: SECTION.summary },
  { step: "Follow the suggested next investigative action.", section: SECTION.nextSteps },
];

export function DemoInvestigationList({
  investigations,
}: {
  investigations: DemoInvestigation[];
}): JSX.Element | null {
  if (investigations.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="demo-investigation" className="card demo-investigation">
      <h2 id="demo-investigation">Start here: a guided access investigation</h2>
      {investigations.map((item) => {
        const href = investigateHref(item.principal.sid, item.resource, {
          access_path: item.access_path,
        });
        return (
          <div key={item.key}>
            <h3>{item.title}</h3>
            <p>
              <strong>{item.question}</strong>
            </p>
            <p>{item.summary}</p>
            <p>
              <Link className="button" href={href}>
                Investigate access
              </Link>{" "}
              <span className="muted">
                Synthetic data · scenarios {item.scenarios.join(" and ")} below ·{" "}
                <Link href={principalHrefForKey(item.principal.sid)}>{item.principal.name}</Link> ·{" "}
                <Link href={directoryHref(item.resource)}>the folder</Link>
              </span>
            </p>
            <h4 id={`walkthrough-${item.key}`}>The five-minute walkthrough</h4>
            <ol className="demo-walkthrough" aria-labelledby={`walkthrough-${item.key}`}>
              {WALKTHROUGH.map((entry, index) => (
                <li key={entry.step}>
                  {entry.section === null || index === 0 ? (
                    entry.step
                  ) : (
                    <Link href={`${href}#${entry.section}`}>{entry.step}</Link>
                  )}
                </li>
              ))}
            </ol>
          </div>
        );
      })}
    </section>
  );
}

/**
 * The second walkthrough (ADG-DEMO-03): how complete the evidence is, and what ADG does when a
 * comparison cannot finish inside its interactive window. Ten steps, four about coverage and
 * six about recovery; the first five link into the real pages, and the rest happen on the
 * comparison page, through the actions it offers.
 */
export const COVERAGE_WALKTHROUGH: readonly { step: string; target: "risks" | "coverage" | "collectors" | "answer" | "drill" | null }[] = [
  { step: "View the finding totals, and how ADG says they may be read.", target: "risks" },
  { step: "Inspect the collection coverage beside the counts.", target: "coverage" },
  {
    step: "Identify the unavailable source: one server's folder scan could not reach it, and ADG still holds its older evidence.",
    target: "collectors",
  },
  {
    step: "Return to the access investigation: its answer stands, and the incomplete scopes cannot change it.",
    target: "answer",
  },
  { step: "Launch the synthetic comparison drill.", target: "drill" },
  { step: "Observe the timed-out state: no partial list is presented as the answer.", target: null },
  { step: "Open “Diagnostics” to inspect the reason: the window, how far it got, what it read.", target: null },
  {
    step: "Choose a supported recovery action: retry inside the standard window. It stops again, this time as incomplete, at a named boundary.",
    target: null,
  },
  {
    step: "Choose “Compare only folder permission entries”: a narrower comparison that fits.",
    target: null,
  },
  { step: "Confirm the final result is marked complete, and that it recovered the earlier attempt.", target: null },
];

export function DemoCoverageAndRecovery({
  investigations,
  comparisons,
}: {
  investigations: DemoInvestigation[];
  comparisons: DemoComparison[];
}): JSX.Element | null {
  const [drill] = comparisons;
  if (drill === undefined) {
    return null;
  }
  const [investigation] = investigations;
  const drillHref = hrefWith("/changes/compare", {
    from: drill.at_from,
    to: drill.at_to,
    time_budget_ms: drill.drill_window_ms === null ? null : String(drill.drill_window_ms),
  });
  const targets: Record<string, string | null> = {
    risks: "/risks#risk-reading",
    coverage: "/risks#risk-coverage",
    collectors: "/collectors",
    answer:
      investigation === undefined
        ? null
        : `${investigateHref(investigation.principal.sid, investigation.resource, {
            access_path: investigation.access_path,
          })}#${SECTION.coverage}`,
    drill: drillHref,
  };
  return (
    <section aria-labelledby="demo-coverage-recovery" className="card demo-investigation">
      <h2 id="demo-coverage-recovery">Then: how complete is the evidence, and what if a comparison cannot finish?</h2>
      <p>
        A number is only as good as the collection behind it. ADG shows, beside every finding total
        and every access answer, which collection scopes the evidence came from, which are
        incomplete, and whether that could change the conclusion. And when a comparison cannot
        finish inside its interactive window, ADG stops, says so, and offers comparisons that can.
      </p>
      <h3>{drill.title}</h3>
      <p>
        <strong>{drill.question}</strong>
      </p>
      <p>{drill.summary}</p>
      <p>
        <Link className="button" href={drillHref} prefetch={false}>
          Run the comparison drill
        </Link>{" "}
        <span className="muted">
          Synthetic data ·{" "}
          {drill.drill_window_ms === null
            ? "standard interactive window"
            : `launched inside a deliberately short ${drill.drill_window_ms} ms window`}
        </span>
      </p>
      <h4 id="walkthrough-coverage-recovery">Coverage, then recovery</h4>
      <ol className="demo-walkthrough" aria-labelledby="walkthrough-coverage-recovery">
        {COVERAGE_WALKTHROUGH.map((entry) => {
          const href = entry.target === null ? null : targets[entry.target];
          return (
            <li key={entry.step}>
              {href === null || href === undefined ? entry.step : <Link href={href}>{entry.step}</Link>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function DemoGenerationList({
  generations,
  baseline,
}: {
  generations: DemoGeneration[];
  baseline: number;
}): JSX.Element {
  return (
    <DataTable
      columns={[
        {
          key: "generation",
          header: "Scan generation",
          render: (generation: DemoGeneration) => (
            <>
              <code>{generation.name}</code>
              {generation.in_baseline ? "" : " (beyond the baseline)"}
            </>
          ),
        },
        { key: "observed", header: "Observed", render: (generation: DemoGeneration) => generation.description },
        {
          key: "state",
          header: "State",
          render: (generation: DemoGeneration) => (
            <span className={generation.applied ? "status-ok" : "muted"}>
              {generation.applied ? "applied" : "not yet applied"}
            </span>
          ),
        },
      ]}
      rows={generations}
      rowKey={(generation) => generation.name}
      caption={
        <span className="muted">
          A reset installs the first {baseline} of {generations.length}. Each generation is a
          set of collector-protocol runs posted through ADG&rsquo;s own ingestion routes.
        </span>
      }
    />
  );
}

const TREATMENT_LABEL: Record<DemoPolicyEntry["treatment"], string> = {
  supported: "Works as in production, on demo records",
  simulated: "Simulation only — the output is inert",
  unavailable: "Not available in the demo",
};

export function DemoPolicySummary({ policy }: { policy: DemoPolicyEntry[] }): JSX.Element {
  const treatments: DemoPolicyEntry["treatment"][] = ["unavailable", "simulated", "supported"];
  return (
    <dl className="demo-policy">
      {treatments.map((treatment) => {
        const entries = policy.filter((entry) => entry.treatment === treatment);
        return (
          <div key={treatment}>
            <dt>
              {TREATMENT_LABEL[treatment]} ({entries.length})
            </dt>
            <dd>
              <ul>
                {entries.map((entry) => (
                  <li key={`${entry.method} ${entry.path}`}>
                    {entry.operation} <code>{`${entry.method} ${entry.path}`}</code>
                    {/* OD-8: say why, in the API's own words, as text a screen reader reads. */}
                    {entry.treatment === "unavailable" ? ` — ${entry.reason}` : null}
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** The whole guide, for one overview. */
export function DemoGuide({
  overview,
  crossAppRefs,
  walkthrough,
}: {
  overview: DemoOverview;
  crossAppRefs?: ReadonlyMap<string, EbmEntityReference>;
  /** Rendered right after the page's title and dataset description (the title comes first). */
  walkthrough?: ReactNode;
}): JSX.Element {
  const dataset = overview.dataset;
  return (
    <>
      <h1>Demo guide: {dataset.company_name}</h1>
      <p>{dataset.description}</p>
      <p className="muted">
        Every page in this environment is the real ADG application reading synthetic data for{" "}
        {dataset.company_name} (<code>{dataset.domain}</code>, snapshot {dataset.snapshot_date},
        seed <code>{dataset.seed}</code>). No Active Directory, file server or collector is
        connected, and nothing here can change real infrastructure.
      </p>
      {walkthrough}

      <DemoInvestigationList investigations={overview.investigations ?? []} />
      <DemoCoverageAndRecovery
        investigations={overview.investigations ?? []}
        comparisons={overview.comparisons ?? []}
      />

      <h2>Scenarios</h2>
      <DemoScenarioList scenarios={overview.scenarios} crossAppRefs={crossAppRefs} />

      <h2>Scan history</h2>
      <DemoGenerationList
        generations={overview.generations}
        baseline={overview.baseline_generations}
      />

      <h2>What the demo lets you change</h2>
      <DemoPolicySummary policy={overview.mutation_policy} />
    </>
  );
}
