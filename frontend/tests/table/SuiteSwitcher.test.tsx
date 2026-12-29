// PORT: copied from CSW frontend/src/components/SuiteSwitcher.test.tsx @ 0663c96 (sha256 7eee3ba5ae7fbb362dc00f978299551c6370c7ebe17abbfcfc45c776c96d5e51).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { parseSuiteConfig } from "@/lib/suite";

import { SuiteSwitcher } from "@/components/SuiteSwitcher";

describe("SuiteSwitcher", () => {
  it("names this application (not a link), the environment, and no other application when none is configured", () => {
    const { container } = render(<SuiteSwitcher config={parseSuiteConfig(undefined, undefined)} />);
    expect(container.querySelector(".env-line")).toHaveTextContent("Environment: Local · no other applications configured");
    expect(container.querySelector("[aria-current='page']")).toHaveTextContent("ADG · Access auditing and governance (this application)");
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container).toHaveTextContent("moving between them grants nothing");
  });

  it("links to the same environment's applications with noreferrer, and nothing appended", () => {
    const config = parseSuiteConfig("staging", JSON.stringify({ staging: { csw: "https://adg.stage.example/", ogwa: "https://ogwa.stage.example/" } }));
    const { container } = render(<SuiteSwitcher config={config} />);
    expect(container.querySelector(".env-line")).toHaveTextContent("Environment: Staging · links stay in Staging");
    const links = [...container.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://adg.stage.example/", "https://ogwa.stage.example/"]);
    for (const a of links) {
      expect(a.getAttribute("rel")).toBe("noreferrer noopener");
      expect(a.getAttribute("href")).not.toMatch(/[?#@]/);
    }
    expect(container.querySelector("[aria-current='page']")?.tagName).not.toBe("A");
  });
});
