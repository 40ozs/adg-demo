// PORT: copied from CSW frontend/src/lib/suite.test.ts @ 0663c96 (sha256 4ffbae95dec92cf86b0189b7ee33f5dcc31a18c5f4010cc55cd5ec6180cbbb37).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
import { describe, expect, it } from "vitest";

import { parseSuiteConfig, validTargetUrl } from "@/lib/suite";

const TARGETS = JSON.stringify({
  demo: { csw: "https://adg.demo.example/", ogwa: "https://ogwa.demo.example/app/" },
  production: { csw: "https://adg.example/" },
});

describe("suite switcher targets", () => {
  it("shows nothing but the environment when nothing is configured", () => {
    expect(parseSuiteConfig(undefined, undefined)).toEqual({ environment: null, targets: [] });
    expect(parseSuiteConfig("demo", undefined)).toEqual({ environment: "demo", targets: [] });
    expect(parseSuiteConfig(undefined, TARGETS)).toEqual({ environment: null, targets: [] });
  });

  it("links only to the build's own environment, never falling back to another", () => {
    expect(parseSuiteConfig("demo", TARGETS).targets.map((t) => t.href)).toEqual([
      "https://adg.demo.example/",
      "https://ogwa.demo.example/app/",
    ]);
    expect(parseSuiteConfig("production", TARGETS).targets.map((t) => t.app)).toEqual(["csw"]);
    expect(parseSuiteConfig("staging", TARGETS).targets).toEqual([]);
    expect(parseSuiteConfig("preview", TARGETS)).toEqual({ environment: null, targets: [] });
  });

  it.each([
    "http://adg.example/",
    "javascript:alert(1)",
    "//adg.example/",
    "/relative",
    "https://user" + ":pass@adg.example/", // split so the repository secret scan (G7) does not read a fixture as a credential
    "https://adg.example/?token=1",
    "https://adg.example/#x",
    "https://adg.example/?",
    "https://adg.example/#",
    "https://adg.example/a b",
    "https://adg.example\\@evil.example/",
    "",
    42,
    null,
  ])("refuses the address %j", (value) => {
    expect(validTargetUrl(value)).toBeNull();
  });

  it("drops malformed JSON, unknown applications and invalid addresses without guessing", () => {
    expect(parseSuiteConfig("demo", "{not json")).toEqual({ environment: "demo", targets: [] });
    expect(parseSuiteConfig("demo", "[]").targets).toEqual([]);
    const mixed = JSON.stringify({ demo: { csw: "http://adg.example/", ogwa: "https://ogwa.example/", other: "https://x.example/" } });
    expect(parseSuiteConfig("demo", mixed).targets.map((t) => t.app)).toEqual(["ogwa"]);
  });
});
