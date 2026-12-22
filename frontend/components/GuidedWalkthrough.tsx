"use client";

import Link from "next/link";
import type { JSX } from "react";
import { useEffect, useRef, useState } from "react";

import { COVERAGE_WALKTHROUGH, WALKTHROUGH } from "@/components/DemoGuide";
import type { DemoComparison, DemoInvestigation, DemoOverview } from "@/lib/contracts";
import { investigateHref, SECTION } from "@/lib/investigation";
import { hrefWith } from "@/lib/paging";

interface GuidedStep {
  id: string;
  phase: "investigation" | "coverage";
  /** The step's own text, exactly as `WALKTHROUGH`/`COVERAGE_WALKTHROUGH` already word it. */
  body: string;
  /** Where to see it for real, or null when this step is read, not visited. */
  href: string | null;
  linkLabel: string | null;
}

function investigationSteps(investigation: DemoInvestigation): GuidedStep[] {
  const href = investigateHref(investigation.principal.sid, investigation.resource, {
    access_path: investigation.access_path,
  });
  return WALKTHROUGH.map((entry, index) => ({
    id: `investigation-${index}`,
    phase: "investigation",
    body: index === 0 ? `${entry.step} The question: ${investigation.question}` : entry.step,
    href: index === 0 ? href : `${href}#${entry.section}`,
    linkLabel: index === 0 ? "Open the investigation" : "Open this part of the answer",
  }));
}

function coverageSteps(investigations: DemoInvestigation[], drill: DemoComparison): GuidedStep[] {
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
  return COVERAGE_WALKTHROUGH.map((entry, index) => ({
    id: `coverage-${index}`,
    phase: "coverage",
    body: entry.step,
    href: entry.target === null ? null : (targets[entry.target] ?? null),
    linkLabel: entry.target === null ? null : "Open this",
  }));
}

/**
 * The walkthrough's steps, built from exactly the metadata `DemoGuide` already renders as a
 * directory (`WALKTHROUGH`, `COVERAGE_WALKTHROUGH`, the dataset's own investigation and
 * comparison) -- no step here says anything that metadata did not. `investigations` and
 * `comparisons` are both optional on `DemoOverview` (an older server omits them): each half
 * contributes no steps when its source is absent, rather than a fabricated one.
 */
export function guidedWalkthroughSteps(overview: DemoOverview): GuidedStep[] {
  const investigations = overview.investigations ?? [];
  const comparisons = overview.comparisons ?? [];
  const [investigation] = investigations;
  const [drill] = comparisons;
  return [
    ...(investigation === undefined ? [] : investigationSteps(investigation)),
    ...(drill === undefined ? [] : coverageSteps(investigations, drill)),
  ];
}

const PHASE_LABEL: Record<GuidedStep["phase"], string> = {
  investigation: "Part 1 — guided investigation",
  coverage: "Part 2 — coverage and recovery",
};

/**
 * A walked version of the same directory `DemoGuide` already renders: one step at a time,
 * with progress, restart and exit, and focus moved to each step's own heading so the change
 * is announced to a screen reader the same way a page navigation would be. It is additive --
 * `DemoScenarioList` and `DemoInvestigationList` keep working exactly as before for a reader
 * who would rather explore directly, and this adds no capability or wording they do not
 * already offer as a plain link.
 */
export function GuidedWalkthrough({ overview }: { overview: DemoOverview }): JSX.Element {
  const steps = guidedWalkthroughSteps(overview);
  const [started, setStarted] = useState(false);
  const [index, setIndex] = useState(0);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    if (started) {
      headingRef.current?.focus();
    }
  }, [started, index]);

  if (steps.length === 0) {
    return (
      <p className="muted">
        This server offers no guided investigation or comparison to walk through step by step
        (an older server omits both; they are optional fields of <code>GET /api/v1/demo</code>).
        Use the scenarios below to explore directly.
      </p>
    );
  }

  if (!started) {
    return (
      <div className="card">
        <p>
          A walked version of the guide below: the same steps, one at a time, with progress and
          a link into the real page for each one.
        </p>
        <button
          type="button"
          className="button"
          onClick={() => {
            setIndex(0);
            setStarted(true);
          }}
        >
          Start guided walkthrough
        </button>
      </div>
    );
  }

  const done = index >= steps.length;
  const step = done ? null : steps[index];
  const isLastStep = index === steps.length - 1;

  return (
    <div className="card" role="group" aria-label="Guided walkthrough">
      {step !== null && (
        <p className="muted">
          {PHASE_LABEL[step.phase]} · Step {index + 1} of {steps.length}
        </p>
      )}
      <h2 ref={headingRef} tabIndex={-1}>
        {done ? "Walkthrough complete" : step?.body}
      </h2>
      {done && <p>You have reached the end. Restart to walk it again, or exit to explore directly.</p>}
      {step?.href !== null && step?.href !== undefined && (
        <p>
          <Link href={step.href} prefetch={false}>
            {step.linkLabel}
          </Link>
        </p>
      )}
      <div className="walkthrough-controls">
        <button type="button" onClick={() => setIndex((current) => Math.max(0, current - 1))} disabled={index === 0}>
          Back
        </button>
        <button
          type="button"
          onClick={() => setIndex((current) => Math.min(steps.length, current + 1))}
          disabled={done}
        >
          {isLastStep ? "Finish" : "Next"}
        </button>
        <button type="button" onClick={() => setIndex(0)} disabled={index === 0 && !done}>
          Restart
        </button>
        <button
          type="button"
          onClick={() => {
            setStarted(false);
            setIndex(0);
          }}
        >
          Exit walkthrough
        </button>
      </div>
    </div>
  );
}
