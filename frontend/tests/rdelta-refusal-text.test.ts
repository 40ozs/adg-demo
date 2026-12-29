// R-FULL delta probe (reviewer): the refusal sentence for each server refusal that names narrowing.
import { describe, expect, it } from "vitest";

import { sortRefusalText } from "@/components/lists/AdgList";
import { ApiRequestError } from "@/lib/api/browser";

const refusal = (detail: Record<string, unknown>) =>
  new ApiRequestError(422, "sort_not_available", "refused", [{ field: "sort", ...detail } as never], null);

describe("R-10 delta: narrowing phrases", () => {
  it("changes window_too_large", () => {
    const text = sortRefusalText(refusal({ issue: "window_too_large", scan_budget: 4000,
      narrowing: ["sort=-at", "a shorter from/to window", "server", "share", "directory"] }));
    console.log("RDELTA changes:", text);
    expect(text).not.toMatch(/sort=|from\/to/);
  });
  it("effective memberships truncated", () => {
    const text = sortRefusalText(refusal({ issue: "truncated",
      narrowing: ["scope=direct", "include=users", "max_depth", "max_nodes", "max_edges"] }));
    console.log("RDELTA memberships:", text);
    expect(text).not.toMatch(/scope=direct|include=users/);
  });
  it("resource principals candidate_limit", () => {
    const text = sortRefusalText(refusal({ issue: "candidate_limit", cap: 5000, candidates: 5001, candidates_exact: false, limit: "cap",
      narrowing: ["a name key (sort=key, sort=identity or sort=through)", "members=users"] }));
    console.log("RDELTA principals:", text);
    expect(text).not.toMatch(/sort=key|members=users/);
  });
});
