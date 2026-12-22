// @vitest-environment jsdom
/**
 * pendingActionReducer/canSubmit (the state machine) already has node:test coverage of
 * the pure transitions. What that can't prove is the hook binding (usePendingAction.ts):
 * that a rendered control actually goes busy, actually blocks a second activation raised
 * while one is in flight, and actually re-enables once the action settles.
 *
 * A real defect was found while writing these tests and has since been FIXED in
 * enterprise-ui 0.2.1 (commit f680fa1): `run`'s guard used to read the `state` captured by
 * its own `useCallback` closure, a render behind the just-dispatched "start". Two
 * activations raised in the *same* React batch both saw the stale "idle" state and the
 * action fired twice, contradicting pending-action.ts's documented guarantee that "a double
 * click/double Enter can never fire the mutation twice". The reducer's duplicate-"start"
 * guard could not help: it runs after `action()` has already been invoked. 0.2.1 replaces the
 * closure read with a synchronously-updated ref. The third test below pins that fix by
 * driving the same-batch path directly, with no `disabled` attribute to mask it.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { usePendingAction } from "enterprise-ui";

function Harness({ action }: { action: () => Promise<void> }) {
  const { run, busy } = usePendingAction();
  return (
    <button type="button" onClick={() => run(action)} disabled={busy}>
      {busy ? "Saving…" : "Save"}
    </button>
  );
}

describe("usePendingAction", () => {
  it("runs the action once and re-enables the control once it settles", async () => {
    const user = userEvent.setup();
    const action = vi.fn().mockResolvedValue(undefined);
    render(<Harness action={action} />);

    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(action).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
  });

  it("blocks a second activation raised while the first is still pending", async () => {
    const user = userEvent.setup();
    let resolveAction: () => void = () => {};
    const action = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAction = resolve;
        }),
    );
    render(<Harness action={action} />);

    await user.click(screen.getByRole("button", { name: "Save" }));
    const busyButton = screen.getByRole("button", { name: "Saving…" });
    expect(busyButton).toBeDisabled();

    await user.click(busyButton);
    expect(action).toHaveBeenCalledTimes(1);

    resolveAction();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
  });

  // Regression for the 0.2.1 fix. Deliberately has no `disabled` binding: the control itself
  // must not be what blocks the second activation, or the hook's own guard is never tested.
  it("fires the action only once when two activations land in the same React batch", async () => {
    const action = vi.fn(() => new Promise<void>(() => {}));  // stays pending
    function UnguardedHarness() {
      const { run } = usePendingAction();
      return (
        <button type="button" onClick={() => run(action)}>
          Save
        </button>
      );
    }
    render(<UnguardedHarness />);
    const button = screen.getByRole("button", { name: "Save" });

    // Two raw clicks inside one act(): React does not re-render between them, so a guard that
    // reads reducer state would still see "idle" on the second and invoke the action twice.
    await act(async () => {
      button.click();
      button.click();
    });

    expect(action).toHaveBeenCalledTimes(1);
  });
});
