// PORT: copied from CSW frontend/src/lib/table/prefs.test.ts @ 0663c96 (sha256 317ee3400f6ab6e5350faa64e2ee409e959834d5659b533c7cb9fcccae78c70c).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { clampWidth, defaultPrefs, loadPrefs, prefsKey, savePrefs, validatePrefs } from "@/lib/table/prefs";

const COLUMNS = [
  { id: "name", label: "Name", mandatory: true },
  { id: "exp", label: "Expiration" },
  { id: "env", label: "Environment", visible: false },
];

describe("column preferences", () => {
  it("defaults to the declared order with optional columns hidden", () => {
    expect(defaultPrefs(COLUMNS)).toEqual({ order: ["name", "exp", "env"], hidden: ["env"], widths: {} });
  });

  it("validates stored choices: unknown columns dropped, new ones appended, mandatory never hidden, widths in range", () => {
    const stored = {
      order: ["exp", "gone", "name", 7],
      hidden: ["name", "exp"],
      widths: { exp: 160, name: 40, env: 120.5, gone: 100 },
    };
    expect(validatePrefs(COLUMNS, stored)).toEqual({
      order: ["exp", "name", "env"],
      hidden: ["exp"],
      widths: { exp: 160 },
    });
    for (const junk of [null, 3, "x", [], { order: "name" }]) {
      expect(validatePrefs(COLUMNS, junk).order).toEqual(["name", "exp", "env"]);
    }
  });

  it("round-trips through this browser's storage under the suite's key, and survives a corrupt entry", () => {
    const key = prefsKey("adg", "findings");
    expect(key).toBe("ebm.adg.table.findings.v1");
    savePrefs(key, { order: ["env", "name", "exp"], hidden: [], widths: { env: 200 } });
    expect(loadPrefs(key, COLUMNS)).toEqual({ order: ["env", "name", "exp"], hidden: [], widths: { env: 200 } });
    // eslint-disable-next-line no-restricted-properties -- the test corrupts the stored column choice
    window.localStorage.setItem(key, "{not json");
    expect(loadPrefs(key, COLUMNS)).toEqual(defaultPrefs(COLUMNS));
  });

  it("clamps widths to 72..1200 pixels", () => {
    expect([clampWidth(10), clampWidth(300.4), clampWidth(5000)]).toEqual([72, 300, 1200]);
  });
});
