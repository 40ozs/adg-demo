// @vitest-environment jsdom
/**
 * SkipLink is plain markup -- a native `<a href="#targetId">`. Its actual payoff, moving
 * focus to the fragment target on activation, is native browser "scroll to the fragment"
 * behavior, and jsdom does not implement that step (verified: activating the link here
 * leaves document.activeElement on the anchor itself, never on the target) -- so that part
 * of the contract is not testable in this harness and is not asserted below; a real
 * browser/e2e check is the only way to prove it. What jsdom *can* prove, and what a
 * keyboard user actually depends on, is asserted instead: the link exists, points at the
 * right id, and is reachable as the very first Tab stop on the page.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { SkipLink } from "enterprise-ui";

describe("SkipLink", () => {
  it("links to the main landmark's id", () => {
    render(
      <div>
        <SkipLink targetId="main">Skip to main content</SkipLink>
        <main id="main" tabIndex={-1}>
          Content
        </main>
      </div>,
    );

    expect(screen.getByRole("link", { name: "Skip to main content" })).toHaveAttribute("href", "#main");
  });

  it("is the first tab stop, before any other interactive content", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <SkipLink targetId="main">Skip to main content</SkipLink>
        <button type="button">Sign in</button>
        <main id="main" tabIndex={-1}>
          Content
        </main>
      </div>,
    );

    await user.tab();
    expect(screen.getByRole("link", { name: "Skip to main content" })).toHaveFocus();
  });
});
