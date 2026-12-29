// PORT: copied from CSW frontend/src/lib/table/sort.test.ts @ 0663c96 (sha256 9bcb0c6c9c98551774947e2ecb6ae4567a51623c5a9caf5620f57456687be86a).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
import { describe, expect, it } from "vitest";

import { knownValue, rankValue, sortComplete, type SortValue, textValue, timeValue } from "@/lib/table/sort";

type Row = { id: string; v: SortValue };
const ids = (rows: readonly Row[]) => rows.map((r) => r.id);
const sort = (rows: Row[], desc = false) => ids(sortComplete(rows, (r) => r.v, (r) => r.id, desc));

describe("sortComplete (contract §8.4)", () => {
  it("orders text case-insensitively, never by code point", () => {
    const rows = [
      { id: "1", v: "beta" },
      { id: "2", v: "Alpha" },
      { id: "3", v: "alpha2" },
      { id: "4", v: "Gamma" },
    ];
    expect(sort(rows)).toEqual(["2", "3", "1", "4"]);
    expect(sort(rows, true)).toEqual(["4", "1", "3", "2"]);
  });

  it("orders numbers numerically, not as their text", () => {
    expect(sort([{ id: "a", v: 10 }, { id: "b", v: 9 }, { id: "c", v: 100 }])).toEqual(["b", "a", "c"]);
  });

  it("orders times chronologically, microseconds included", () => {
    const t = (iso: string) => timeValue(iso);
    const rows = [
      { id: "a", v: t("2026-10-01T12:00:00.000002Z") },
      { id: "b", v: t("2026-10-01T12:00:00.000001Z") },
      { id: "c", v: t("2026-09-30T23:59:59Z") },
    ];
    expect(sort(rows)).toEqual(["c", "b", "a"]);
  });

  it("puts no-values last in both directions (SD-S2), ordered by id in the sort's direction", () => {
    const rows = [
      { id: "b", v: null },
      { id: "x", v: 2 },
      { id: "a", v: null },
      { id: "y", v: 1 },
    ];
    expect(sort(rows)).toEqual(["y", "x", "a", "b"]);
    expect(sort(rows, true)).toEqual(["x", "y", "b", "a"]);
  });

  it("orders severities as the owner's examples: Critical → Low → Unknown, and Low → Critical → Unknown", () => {
    const order = ["low", "medium", "high", "critical"];
    const rows = ["medium", null, "critical", "low", "high"].map((s) => ({ id: s ?? "unknown", v: rankValue(order, s) }));
    expect(sort(rows, true)).toEqual(["critical", "high", "medium", "low", "unknown"]);
    expect(sort(rows)).toEqual(["low", "medium", "high", "critical", "unknown"]);
  });

  it("orders booleans false before true and states by their documented rank", () => {
    expect(sort([{ id: "t", v: true }, { id: "f", v: false }])).toEqual(["f", "t"]);
    const order = ["info", "low", "medium", "high", "critical"];
    const rows = ["high", "info", "critical", "bogus"].map((s, i) => ({ id: String(i), v: rankValue(order, s) }));
    expect(sort(rows, true)).toEqual(["2", "0", "1", "3"]);
  });

  it("is deterministic: equal values break on the id; reversal is exact", () => {
    const rows = [
      { id: "c", v: "same" },
      { id: "a", v: "same" },
      { id: "b", v: "same" },
    ];
    expect(sort(rows)).toEqual(["a", "b", "c"]);
    expect(sort(rows, true)).toEqual(["c", "b", "a"]);
  });

  it("treats blank text, never and unparsable times as no value", () => {
    expect(textValue("  ")).toBeNull();
    expect(timeValue("never")).toBeNull();
    expect(timeValue({ state: "withheld" })).toBeNull();
  });
});

describe("value helpers", () => {
  it("reads only known fields; a withheld field is no value", () => {
    expect(knownValue({ state: "known", value: 3 })).toBe(3);
    expect(knownValue({ state: "withheld" })).toBeUndefined();
    expect(knownValue({ state: "unknown", value: "x" })).toBeUndefined();
    // A withheld name is no value like any other withheld field (the "" exception is gone, SD-S2/SD-S4).
    expect(textValue({ state: "withheld" })).toBeNull();
  });
});
