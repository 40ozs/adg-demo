/**
 * Parity (D-ADG-7): every module copied from CSW equals its vendored CSW source except the declared seams.
 *
 * The snapshot under `csw-0663c96/` is CSW's file at the pinned commit (line endings normalised to LF); its sha256 is
 * recorded in the ADG copy's header. The ADG copy must be exactly: the two header lines, then the snapshot with each
 * declared seam applied. A change to a copied file that is not declared in `seams.ts` fails here.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { CSW_COMMIT, MODULES, SNAPSHOT_DIR } from "./seams";

const ROOT = path.resolve(__dirname, "../..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");

describe.each(MODULES)("$adg is CSW $csw at the pinned commit", (module) => {
  const snapshot = read(`${SNAPSHOT_DIR}/${module.csw}.csw`);
  const copy = read(module.adg);
  const [first, second, ...rest] = copy.split("\n");
  const body = rest.join("\n");
  const prelude = module.prelude ?? "";
  const sha = createHash("sha256").update(snapshot).digest("hex");

  it("carries a provenance header naming the CSW path, the commit and the source's sha256", () => {
    expect(first).toBe(`// PORT: copied from CSW frontend/${module.csw} @ ${CSW_COMMIT} (sha256 ${sha}).`);
    expect(second).toMatch(/^\/\/ PORT: differs only by the seams declared in tests\/parity\/seams\.ts/);
  });

  it("differs from the snapshot only by its declared seams", () => {
    let expected = snapshot;
    for (const seam of module.seams) {
      const found = expected.split(seam.from).length - 1;
      expect(found, `seam "${seam.why}" must match the snapshot ${String(seam.count ?? 1)} time(s)`).toBe(seam.count ?? 1);
      expected = expected.split(seam.from).join(seam.to);
    }
    expect(body).toBe(prelude + expected);
  });
});

describe("the snapshot", () => {
  it("names each module only once", () => {
    const names = MODULES.map((m) => m.adg);
    expect(new Set(names).size).toBe(names.length);
  });
});
