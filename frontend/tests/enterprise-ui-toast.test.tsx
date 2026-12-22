// @vitest-environment jsdom
/**
 * enterprise-ui's ToastProvider/useToast has no node:test coverage of its own because the
 * provider/context wiring IS the component -- there is no pure logic module behind it to
 * exercise without a DOM. This is the only place "a toast appears, is announced, and
 * dismisses" is proven at all.
 */
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { ToastProvider, useToast } from "enterprise-ui";
import type { ToastTone } from "enterprise-ui";

function Trigger({ tone }: { tone?: ToastTone }) {
  const { notify } = useToast();
  return (
    <button type="button" onClick={() => notify({ message: "Saved successfully", tone })}>
      Notify
    </button>
  );
}

describe("ToastProvider / useToast", () => {
  it("renders a toast on notify, announced via the status live-region role", async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Notify" }));

    const toast = screen.getByRole("status");
    expect(within(toast).getByText("Saved successfully")).toBeInTheDocument();
  });

  it("gives a danger toast the assertive alert role instead of status", async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Trigger tone="danger" />
      </ToastProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Notify" }));

    expect(screen.getByRole("alert")).toHaveTextContent("Saved successfully");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("dismisses when its own dismiss control is activated", async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Notify" }));
    expect(screen.getByRole("status")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Dismiss notification" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
