// PORT: copied from CSW frontend/src/lib/table/state.test.ts @ 0663c96 (sha256 65148b80492d482feec9377f7775d7ae87e0ae2397084d971470b8cecfe6391a).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
import { describe, expect, it } from "vitest";

import { defaultState, isFiltered, readState, type StateSpec, writeState } from "@/lib/table/state";

const SPEC: StateSpec = {
  sorts: ["not_after", "-not_after", "display_name"],
  defaultSort: "not_after",
  filters: [
    { id: "exp", label: "Expiration", options: [{ value: "w30", label: "Expiring within 30 days" }] },
    { id: "status", label: "Status", options: [{ value: "open", label: "Open" }], defaultValue: "open" },
  ],
  searchable: true,
  prefix: "",
};

describe("list state in the URL fragment", () => {
  it("reads defaults from an empty fragment, and a valid fragment exactly", () => {
    expect(readState(SPEC, "")).toEqual({ state: defaultState(SPEC), ignored: [] });
    const { state, ignored } = readState(SPEC, "#sort=-not_after&q=portal&size=50&page=2&exp=w30&status=");
    expect(ignored).toEqual([]);
    expect(state).toEqual({ sort: "-not_after", q: "portal", size: 50, page: 2, filters: { exp: "w30", status: "" } });
  });

  it("drops every invalid or unknown value and names it", () => {
    const { state, ignored } = readState(SPEC, "#sort=-display_name&q=%01x&size=30&page=0&exp=w31&nope=1");
    expect(state).toEqual(defaultState(SPEC));
    expect(ignored).toEqual(["sort", "search", "rows per page", "page", "expiration", "an unknown parameter"]);
    expect(readState(SPEC, `#q=${"x".repeat(201)}`).ignored).toEqual(["search"]);
    expect(readState({ ...SPEC, searchable: false }, "#q=x").ignored).toEqual(["an unknown parameter"]);
  });

  it("writes only what differs from the defaults, and leaves other tables' parameters alone", () => {
    const hash = writeState(
      SPEC,
      { ...defaultState(SPEC), q: "a b", page: 3, filters: { exp: "w30", status: "" } },
      "#runs.page=2",
    );
    expect(hash).toBe("#runs.page=2&q=a+b&page=3&exp=w30&status=");
    expect(readState(SPEC, hash).state.q).toBe("a b");
    expect(writeState(SPEC, defaultState(SPEC), "#sort=display_name")).toBe("");
    const runs: StateSpec = { ...SPEC, prefix: "runs." };
    expect(readState(runs, hash).state.page).toBe(2);
    expect(writeState(runs, defaultState(runs), hash)).toBe("#q=a+b&page=3&exp=w30&status=");
  });

  it("calls a list filtered when a filter or the search differs from its default", () => {
    expect(isFiltered(SPEC, defaultState(SPEC))).toBe(false);
    expect(isFiltered(SPEC, { ...defaultState(SPEC), filters: { exp: "", status: "" } })).toBe(true);
    expect(isFiltered(SPEC, { ...defaultState(SPEC), q: "x" })).toBe(true);
    expect(isFiltered(SPEC, { ...defaultState(SPEC), sort: "display_name", page: 4 })).toBe(false);
  });
});
