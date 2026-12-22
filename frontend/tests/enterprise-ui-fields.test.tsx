// @vitest-environment jsdom
/**
 * Field/Input/Select/Checkbox/RadioGroup all claim "visible label, error association,
 * clear invalid state" (COMPONENT-SPEC.md). That claim is only true if getByLabelText
 * actually resolves and aria-describedby/aria-invalid actually land on the real control --
 * none of which a pure-logic test (field-logic.ts just joins id strings) can prove.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { Checkbox, Field, Input, RadioGroup, Select } from "enterprise-ui";

describe("Input", () => {
  it("associates its visible label with the control", () => {
    render(<Input label="Display name" />);
    expect(screen.getByLabelText("Display name")).toBeInTheDocument();
  });

  it("links hint and error text through aria-describedby and marks the field invalid", () => {
    render(<Input label="Email" hint="Work email only" error="Required" />);
    const input = screen.getByLabelText("Email");

    expect(input).toHaveAttribute("aria-invalid", "true");
    const describedBy = input.getAttribute("aria-describedby")!.split(" ");
    expect(describedBy).toHaveLength(2);

    const error = screen.getByRole("alert");
    expect(error).toHaveTextContent("Required");
    expect(describedBy).toContain(error.id);
  });

  it("carries no aria-invalid and no error text when there is no error", () => {
    render(<Input label="Nickname" hint="Optional" />);
    expect(screen.getByLabelText("Nickname")).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Select", () => {
  it("is reachable by its label and lists its options", () => {
    render(
      <Select
        label="Severity"
        options={[
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ]}
      />,
    );

    expect(screen.getByLabelText("Severity")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "High" })).toBeInTheDocument();
  });
});

describe("Checkbox", () => {
  it("associates its label and wires error the same way Field does", () => {
    render(<Checkbox label="I agree" error="You must agree to continue" />);
    const checkbox = screen.getByLabelText("I agree");

    expect(checkbox).toHaveAttribute("aria-invalid", "true");
    expect(checkbox).toHaveAttribute("aria-describedby", screen.getByRole("alert").id);
  });
});

describe("RadioGroup", () => {
  it("groups its options under one legend and reports the checked option", () => {
    render(
      <RadioGroup
        name="tier"
        legend="Risk tier"
        value="medium"
        onChange={() => {}}
        options={[
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
        ]}
      />,
    );

    expect(screen.getByRole("group", { name: "Risk tier" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Medium" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Low" })).not.toBeChecked();
  });

  it("fires onChange with the selected option's value", async () => {
    const user = userEvent.setup();
    let picked: string | undefined;
    render(
      <RadioGroup
        name="tier"
        legend="Risk tier"
        value="low"
        onChange={(value) => {
          picked = value;
        }}
        options={[
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ]}
      />,
    );

    await user.click(screen.getByRole("radio", { name: "High" }));
    expect(picked).toBe("high");
  });
});

describe("Field", () => {
  it("is usable directly for a custom control, still associating label/id/aria-describedby", () => {
    render(
      <Field label="Custom" hint="hint text">
        {(fieldProps) => <textarea {...fieldProps} />}
      </Field>,
    );

    const textarea = screen.getByLabelText("Custom");
    expect(textarea).toHaveAttribute("aria-describedby", screen.getByText("hint text").id);
  });
});
