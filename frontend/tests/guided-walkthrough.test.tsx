// @vitest-environment jsdom
/**
 * P13: the guided walkthrough is a stepper over the same metadata the demo guide already
 * renders as a directory. These tests cover what the directory form cannot: progress,
 * restart, exit, and that focus actually moves to each step's own heading.
 */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { COVERAGE_WALKTHROUGH, WALKTHROUGH } from "@/components/DemoGuide";
import { GuidedWalkthrough, guidedWalkthroughSteps } from "@/components/GuidedWalkthrough";
import type { DemoComparison, DemoInvestigation, DemoOverview } from "@/lib/contracts";

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    prefetch,
    ...rest
  }: {
    children: React.ReactNode;
    href: string;
    prefetch?: boolean;
  }) => (
    <a href={href} data-prefetch={prefetch === false ? "off" : undefined} {...rest}>
      {children}
    </a>
  ),
}));

const FATIMA = "S-1-5-21-3949361974-1583827165-633756269-1323";
const APOLLO = "\\\\GP-ENG-FS01\\Engineering\\Projects\\Apollo";

const apollo: DemoInvestigation = {
  key: "apollo",
  title: "Why can a long-tenured engineer still modify the Apollo project folder?",
  question: `Why does Fatima Gordon have access to ${APOLLO}?`,
  principal: { kind: "person", name: "Fatima Gordon", sid: FATIMA },
  resource: APOLLO,
  access_path: "remote_smb",
  summary: "Named directly, and through five nested groups.",
  scenarios: ["C", "H"],
};

const drill: DemoComparison = {
  key: "first-to-latest",
  title: "What is different between the first scan and the latest?",
  question: "What is different across the estate between 2026-09-03 and 2026-10-01?",
  at_from: "2026-09-03T06:00:00Z",
  at_to: "2026-10-01T06:00:00Z",
  drill_window_ms: 1,
  summary: "The estate-wide comparison of ADG's first and latest scans.",
};

const baseOverview: DemoOverview = {
  runtime_mode: "demo",
  dataset: {
    key: "genesee-press-v1",
    company_name: "Genesee Press",
    domain: "corp.geneseepress.example",
    snapshot_date: "2026-10-01",
    seed: "genesee-press-v1",
    synthetic: true,
    description: "A fictional company.",
    facts: {},
  },
  generations: [],
  baseline_generations: 0,
  next_generation: null,
  scenarios: [],
  mutation_policy: [],
};

describe("guidedWalkthroughSteps", () => {
  it("builds nothing from an overview that offers neither field", () => {
    expect(guidedWalkthroughSteps(baseOverview)).toHaveLength(0);
  });

  it("builds exactly the investigation walkthrough's steps when only it is present", () => {
    const steps = guidedWalkthroughSteps({ ...baseOverview, investigations: [apollo] });
    expect(steps).toHaveLength(WALKTHROUGH.length);
    expect(steps.every((step) => step.phase === "investigation")).toBe(true);
  });

  it("adds the coverage steps too once a comparison is offered", () => {
    const steps = guidedWalkthroughSteps({
      ...baseOverview,
      investigations: [apollo],
      comparisons: [drill],
    });
    expect(steps).toHaveLength(WALKTHROUGH.length + COVERAGE_WALKTHROUGH.length);
  });

  it("never fabricates an 'answer' link when there is no investigation to answer for", () => {
    const steps = guidedWalkthroughSteps({ ...baseOverview, comparisons: [drill] });
    expect(steps).toHaveLength(COVERAGE_WALKTHROUGH.length);
    // COVERAGE_WALKTHROUGH[3] targets "answer"; with no investigation it must stay unlinked.
    expect(steps[3]?.href).toBeNull();
  });
});

describe("GuidedWalkthrough", () => {
  it("is honest when the server offers nothing to walk through", () => {
    render(<GuidedWalkthrough overview={baseOverview} />);

    expect(screen.getByText(/offers no guided investigation or comparison/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start guided walkthrough" })).toBeNull();
  });

  it("starts collapsed, with direct exploration unaffected", () => {
    render(<GuidedWalkthrough overview={{ ...baseOverview, investigations: [apollo] }} />);

    expect(screen.getByRole("button", { name: "Start guided walkthrough" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Guided walkthrough" })).toBeNull();
  });

  it("shows step 1 of N and moves focus to its heading on start", async () => {
    const user = userEvent.setup();
    render(<GuidedWalkthrough overview={{ ...baseOverview, investigations: [apollo] }} />);

    await user.click(screen.getByRole("button", { name: "Start guided walkthrough" }));

    expect(screen.getByText(`Step 1 of ${WALKTHROUGH.length}`, { exact: false })).toBeInTheDocument();
    const heading = screen.getByRole("heading", { level: 2 });
    expect(document.activeElement).toBe(heading);
  });

  it("moves to step 2 and refocuses its heading, by keyboard alone", async () => {
    const user = userEvent.setup();
    render(<GuidedWalkthrough overview={{ ...baseOverview, investigations: [apollo] }} />);

    await user.click(screen.getByRole("button", { name: "Start guided walkthrough" }));
    const firstHeading = screen.getByRole("heading", { level: 2 }).textContent;

    // Tab to "Next" and activate it with the keyboard, not a click.
    await user.tab(); // Back
    await user.tab(); // Next
    expect(screen.getByRole("button", { name: "Next" })).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(screen.getByText(`Step 2 of ${WALKTHROUGH.length}`, { exact: false })).toBeInTheDocument();
    const secondHeading = screen.getByRole("heading", { level: 2 });
    expect(document.activeElement).toBe(secondHeading);
    expect(secondHeading.textContent).not.toBe(firstHeading);
  });

  it("disables Back on the first step and Restart once there is nowhere to restart from", async () => {
    const user = userEvent.setup();
    render(<GuidedWalkthrough overview={{ ...baseOverview, investigations: [apollo] }} />);
    await user.click(screen.getByRole("button", { name: "Start guided walkthrough" }));

    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Restart" })).toBeDisabled();
  });

  it("restarts to step 1 from a later step", async () => {
    const user = userEvent.setup();
    render(<GuidedWalkthrough overview={{ ...baseOverview, investigations: [apollo] }} />);
    await user.click(screen.getByRole("button", { name: "Start guided walkthrough" }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("Step 3 of", { exact: false })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Restart" }));

    expect(screen.getByText(`Step 1 of ${WALKTHROUGH.length}`, { exact: false })).toBeInTheDocument();
  });

  it("exits back to direct exploration, without losing it", async () => {
    const user = userEvent.setup();
    render(<GuidedWalkthrough overview={{ ...baseOverview, investigations: [apollo] }} />);
    await user.click(screen.getByRole("button", { name: "Start guided walkthrough" }));

    await user.click(screen.getByRole("button", { name: "Exit walkthrough" }));

    expect(screen.getByRole("button", { name: "Start guided walkthrough" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Guided walkthrough" })).toBeNull();
  });

  it("reaches an honest completion state after the last step, offering restart and exit", async () => {
    const user = userEvent.setup();
    render(<GuidedWalkthrough overview={{ ...baseOverview, investigations: [apollo] }} />);
    await user.click(screen.getByRole("button", { name: "Start guided walkthrough" }));

    for (let i = 0; i < WALKTHROUGH.length; i += 1) {
      await user.click(screen.getByRole("button", { name: /^(Next|Finish)$/ }));
    }

    const heading = screen.getByRole("heading", { level: 2, name: "Walkthrough complete" });
    expect(document.activeElement).toBe(heading);
    expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Exit walkthrough" })).toBeInTheDocument();
  });

  it("links each step at its real page and section, never inventing one", async () => {
    const user = userEvent.setup();
    render(
      <GuidedWalkthrough
        overview={{ ...baseOverview, investigations: [apollo], comparisons: [drill] }}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Start guided walkthrough" }));
    await user.click(screen.getByRole("button", { name: "Next" }));

    const link = within(screen.getByRole("group")).getByRole("link");
    const href = new URL(link.getAttribute("href") ?? "", "http://x");
    expect(href.pathname).toBe("/access/investigate");
    expect(href.hash).toBe("#question");
  });
});
