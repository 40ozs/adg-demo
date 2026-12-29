// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { applyLegacyLink, translateLegacyLink } from "@/lib/table/legacy-links";

describe("translating a legacy query link to fragment state", () => {
  it("moves a findings link's filters into the fragment and leaves its scope in the query", () => {
    expect(translateLegacyLink("/risks", "?severity=high&rule=R1&status=all&place=P&principal=S-1", "")).toEqual({
      search: "?place=P&principal=S-1",
      hash: "#severity=high&rule=R1&status=all",
      dropped: [],
    });
  });

  it("turns a paging trail into a page number and drops the cursors", () => {
    expect(translateLegacyLink("/risks", "?trail=aaa~bbb", "")?.hash).toBe("#page=3");
    expect(translateLegacyLink("/risks/alerts", "?trigger=access&trail=aaa", "")?.hash).toBe("#trigger=access&page=2");
    expect(translateLegacyLink("/identities/users", "?q=ann&p=aaa~bbb~ccc", "")?.hash).toBe("#q=ann&page=4");
  });

  it("names a trail it cannot read and a repeated value it cannot carry", () => {
    expect(translateLegacyLink("/risks", "?trail=a%20b", "")).toEqual({ search: "", hash: "", dropped: ["page"] });
    expect(translateLegacyLink("/risks", "?severity=high&severity=low", "")).toEqual({
      search: "",
      hash: "#severity=high",
      dropped: ["all but the first severity"],
    });
  });

  it("keeps the query a record needs: a change history's kind and key", () => {
    expect(translateLegacyLink("/changes", "?kind=resource&key=fs01&days=30&show=all", "")).toEqual({
      search: "?kind=resource&key=fs01",
      hash: "#days=30&show=all",
      dropped: [],
    });
  });

  it("carries a campaign's view and drops a cursor that has no page", () => {
    // The status filter moves to the fragment; the scope the server render reads (mine, target, principal, view) stays.
    const campaign = translateLegacyLink("/governance/campaigns/c1", "?mine=1&status=pending", "");
    expect(campaign?.hash).toBe("#status=pending");
    expect(campaign?.search).toBe("?mine=1");
    expect(translateLegacyLink("/simulations", "?cursor=abc", "")).toEqual({ search: "", hash: "", dropped: ["cursor"] });
  });

  it("leaves unrelated query parameters where they are, and an address with nothing legacy alone", () => {
    expect(translateLegacyLink("/risks", "?utm=1&severity=high", "")?.search).toBe("?utm=1");
    expect(translateLegacyLink("/risks", "", "#severity=high")).toBeNull();
    expect(translateLegacyLink("/risks", "?utm=1", "")).toBeNull();
    expect(translateLegacyLink("/search", "?q=x", "")).toBeNull();
    expect(translateLegacyLink("/", "?severity=high", "")).toBeNull();
  });

  it("lets a fragment already on the address win, and says so", () => {
    expect(translateLegacyLink("/risks", "?severity=high", "#severity=low")).toEqual({
      search: "",
      hash: "#severity=low",
      dropped: ["severity (the address already says)"],
    });
  });

  it("is idempotent: translating the result again changes nothing", () => {
    const once = translateLegacyLink("/risks", "?severity=high&trail=aaa", "");
    expect(translateLegacyLink("/risks", once?.search ?? "", once?.hash ?? "")).toBeNull();
  });
});

describe("applying it to the address", () => {
  it("rewrites the address once with replaceState, adding no history entry", () => {
    window.history.replaceState(null, "", "/risks?severity=high&status=all");
    const before = window.history.length;
    expect(applyLegacyLink()).toEqual([]);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe("/risks#severity=high&status=all");
    expect(window.history.length).toBe(before);
    expect(applyLegacyLink()).toBeNull();
  });
});
