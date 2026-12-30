import { describe, expect, it } from "vitest";

import { developmentSignInAvailable } from "@/lib/auth/development";

describe("developmentSignInAvailable", () => {
  it.each([
    [true, "development", true],
    [true, "production", false],
    [true, "test", false],
    [true, "", false],
    [true, "Development", false],
    [true, "staging", false],
    [false, "development", false],
    [false, "production", false],
  ])("development=%s environment=%j gives %s", (development, environment, expected) => {
    expect(developmentSignInAvailable({ development, environment })).toBe(expected);
  });

  it("refuses an environment the API did not send", () => {
    expect(developmentSignInAvailable({ development: true } as { development: boolean; environment: string })).toBe(false);
  });
});
