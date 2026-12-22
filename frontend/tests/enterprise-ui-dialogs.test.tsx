// @vitest-environment jsdom
/**
 * Modal, ConfirmDialog and DetailPanel all share one focus-trap implementation
 * (dialog-focus-trap.ts / focus-trap.ts). That pure logic already has node:test coverage
 * of *what it decides*, but only an actually-rendered dialog can prove Tab really stays
 * inside it and focus really comes back to the trigger on close -- a focus trap that
 * silently fails to attach is exactly the defect class pure-logic tests can't catch.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import * as React from "react";

import { ConfirmDialog, DetailPanel, Modal } from "enterprise-ui";

function ModalHarness() {
  const [open, setOpen] = React.useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open modal
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title="Example dialog">
        <label>
          First field
          <input type="text" />
        </label>
        <button type="button">Last action</button>
      </Modal>
    </div>
  );
}

describe("Modal", () => {
  it("opens as a labelled dialog and moves focus inside it", async () => {
    const user = userEvent.setup();
    render(<ModalHarness />);

    await user.click(screen.getByRole("button", { name: "Open modal" }));

    const dialog = screen.getByRole("dialog", { name: "Example dialog" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByRole("button", { name: "Close dialog" })).toHaveFocus();
  });

  it("traps Tab so focus cycles inside the dialog rather than escaping to the page", async () => {
    const user = userEvent.setup();
    render(<ModalHarness />);
    await user.click(screen.getByRole("button", { name: "Open modal" }));

    const closeButton = screen.getByRole("button", { name: "Close dialog" });
    const lastAction = screen.getByRole("button", { name: "Last action" });
    expect(closeButton).toHaveFocus();

    await user.tab();
    expect(screen.getByLabelText("First field")).toHaveFocus();
    await user.tab();
    expect(lastAction).toHaveFocus();

    // Forward past the last focusable wraps to the first -- never out to "Open modal".
    await user.tab();
    expect(closeButton).toHaveFocus();

    // Backward past the first wraps to the last.
    await user.tab({ shift: true });
    expect(lastAction).toHaveFocus();
  });

  it("closes on Escape and restores focus to the element that opened it", async () => {
    const user = userEvent.setup();
    render(<ModalHarness />);
    const trigger = screen.getByRole("button", { name: "Open modal" });

    await user.click(trigger);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});

describe("ConfirmDialog", () => {
  it("fires onConfirm exactly once and is keyboard-operable", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        open
        title="Delete item"
        consequence="This cannot be undone."
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    // Initial focus lands on Close; Tab, Tab reaches Confirm (Close -> Cancel -> Confirm).
    await user.tab();
    await user.tab();
    expect(screen.getByRole("button", { name: "Confirm" })).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("fires onCancel exactly once on cancel", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        open
        title="Delete item"
        consequence="This cannot be undone."
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe("DetailPanel", () => {
  it("renders, is dismissible, and restores focus to the trigger on close", async () => {
    const user = userEvent.setup();

    function Harness() {
      const [open, setOpen] = React.useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open panel
          </button>
          <DetailPanel open={open} onClose={() => setOpen(false)} title="Finding detail">
            <p>Detail body</p>
          </DetailPanel>
        </div>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open panel" });
    await user.click(trigger);

    expect(screen.getByRole("dialog", { name: "Finding detail" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Close panel" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
