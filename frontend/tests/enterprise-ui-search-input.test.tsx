// @vitest-environment jsdom
/**
 * debounce.ts (the timer scheduling) already has node:test coverage with injected fake
 * timers; what it doesn't prove is that SearchInput actually wires it to a real input's
 * onChange -- that onSearch stays silent while the user is still typing and fires once,
 * with the final value, after they stop.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";

import { SearchInput } from "enterprise-ui";

function Harness({ onSearch }: { onSearch: (value: string) => void }) {
  const [value, setValue] = React.useState("");
  return <SearchInput label="Search resources" value={value} onChange={setValue} onSearch={onSearch} />;
}

describe("SearchInput", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays silent while typing and fires onSearch once, with the final value, after it settles", () => {
    const onSearch = vi.fn();
    render(<Harness onSearch={onSearch} />);
    const input = screen.getByLabelText("Search resources");

    fireEvent.change(input, { target: { value: "a" } });
    vi.advanceTimersByTime(150);
    fireEvent.change(input, { target: { value: "ab" } });
    vi.advanceTimersByTime(150);
    expect(onSearch).not.toHaveBeenCalled();

    vi.advanceTimersByTime(150);
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onSearch).toHaveBeenCalledWith("ab");
    expect(input).toHaveValue("ab");
  });

  it("debounces a clear the same way it debounces typing", () => {
    const onSearch = vi.fn();
    render(<Harness onSearch={onSearch} />);
    const input = screen.getByLabelText("Search resources");

    fireEvent.change(input, { target: { value: "resource" } });
    vi.advanceTimersByTime(300);
    expect(onSearch).toHaveBeenLastCalledWith("resource");

    fireEvent.change(input, { target: { value: "" } });
    vi.advanceTimersByTime(300);
    expect(onSearch).toHaveBeenLastCalledWith("");
    expect(onSearch).toHaveBeenCalledTimes(2);
  });
});
