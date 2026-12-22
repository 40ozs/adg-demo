// @vitest-environment jsdom
/**
 * Tabs' roving-tabindex keyboard logic lives inline in the component (not split into a
 * pure module), so this is the only coverage of whether the WAI-ARIA Tabs pattern it
 * claims to implement actually works: correct roles/aria-selected, arrow-key movement
 * that skips disabled tabs, and the tab<->panel id association.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import * as React from "react";

import { Tabs } from "enterprise-ui";
import type { TabItem } from "enterprise-ui";

const TAB_ITEMS: TabItem[] = [
  { key: "overview", label: "Overview", panel: <p>Overview content</p> },
  { key: "access", label: "Access", panel: <p>Access content</p> },
  { key: "blocked", label: "Blocked", panel: <p>Never shown</p>, disabled: true },
];

function Harness() {
  const [activeKey, setActiveKey] = React.useState("overview");
  return <Tabs label="Sections" tabs={TAB_ITEMS} activeKey={activeKey} onChange={setActiveKey} />;
}

describe("Tabs", () => {
  it("exposes the tablist/tab/tabpanel roles and associates each panel with its tab", () => {
    render(<Harness />);

    expect(screen.getByRole("tablist", { name: "Sections" })).toBeInTheDocument();

    const overviewTab = screen.getByRole("tab", { name: "Overview" });
    expect(overviewTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Access" })).toHaveAttribute("aria-selected", "false");

    const panel = screen.getByRole("tabpanel", { name: "Overview" });
    expect(panel).toHaveTextContent("Overview content");
    expect(overviewTab).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveAttribute("aria-labelledby", overviewTab.id);
  });

  it("moves selection and focus with the arrow keys, wrapping past a disabled tab", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("tab", { name: "Overview" }));

    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Access" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Access" })).toHaveFocus();

    // Blocked (disabled) sits between Access and Overview -- ArrowRight must skip it.
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Blocked" })).toHaveAttribute("aria-selected", "false");

    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("tab", { name: "Access" })).toHaveAttribute("aria-selected", "true");
  });

  it("gives only the selected tab a Tab stop (roving tabindex)", () => {
    render(<Harness />);

    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("tab", { name: "Access" })).toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("tab", { name: "Blocked" })).toHaveAttribute("tabindex", "-1");
  });
});
