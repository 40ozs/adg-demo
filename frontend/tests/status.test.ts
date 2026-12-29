/**
 * The status dictionary: one tone and label per status, success only for a verified state, and independent of
 * any sort order.
 */
import { describe, expect, it } from "vitest";

import { LEGACY_TONE, statusOf, type StatusDomain } from "@/lib/status";
import { severityTone } from "@/lib/risks";
import { severityTone as changeSeverityTone } from "@/lib/changes";
import { scopeStateWords, verdictWords } from "@/lib/coverage";

describe("severity", () => {
  it("is danger for critical and high, warning for medium, neutral for low and informational", () => {
    expect(["critical", "high", "medium", "low", "informational", "info"].map((v) => statusOf("severity", v).tone)).toEqual([
      "danger", "danger", "warning", "neutral", "neutral", "neutral",
    ]);
  });

  it("is never success: low is not good news", () => {
    for (const value of ["critical", "high", "medium", "low", "informational", "info"]) {
      expect(statusOf("severity", value).tone).not.toBe("success");
    }
    expect(severityTone("low")).toBe("neutral");
    expect(severityTone("informational")).toBe("neutral");
    expect(changeSeverityTone("low")).toBe("neutral");
    expect(changeSeverityTone("info")).toBe("neutral");
  });
});

describe("other vocabularies", () => {
  it("shows a verdict as neutral text and indeterminate as a warning", () => {
    expect(["granted", "denied", "no_grant"].map((v) => statusOf("verdict", v).tone)).toEqual(["neutral", "neutral", "neutral"]);
    expect(statusOf("verdict", "no_grant").label).toBe("no grant");
    expect(statusOf("verdict", "indeterminate").tone).toBe("warning");
  });

  it("qualifies every certainty but certain", () => {
    expect(["certain", "at_most", "at_least", "uncertain"].map((v) => statusOf("certainty", v).tone)).toEqual([
      "neutral", "warning", "warning", "warning",
    ]);
  });

  it("is success nowhere in these vocabularies: a finished collection result (complete, succeeded) is neutral (owner, final fixes)", () => {
    const success: string[] = [];
    for (const [domain, values] of Object.entries({
      verdict: ["granted", "denied", "no_grant", "indeterminate"],
      certainty: ["certain", "at_most", "at_least", "uncertain"],
      limitingLayer: ["both", "smb_share", "ntfs", "none", "unknown"],
      scopeState: ["collected", "partial", "unavailable", "failed", "running"],
      completeness: ["complete", "partial", "none", "in_progress"],
      coverage: ["complete", "partial", "incomplete", "none"],
      alertState: ["open", "notice", "resolved"],
      runStatus: ["failed", "partial", "running", "succeeded"],
    }) as [StatusDomain, string[]][]) {
      for (const value of values) if (statusOf(domain, value).tone === "success") success.push(`${domain}:${value}`);
    }
    expect(success).toEqual([]);
    expect(["completeness:complete", "coverage:complete", "runStatus:succeeded"].map((k) => statusOf(k.split(":")[0] as StatusDomain, k.split(":")[1] as string).tone)).toEqual(["neutral", "neutral", "neutral"]);
  });

  it("keeps collection coverage as text, partial and unavailable as warnings, failed as danger, running as neutral", () => {
    expect(scopeStateWords("collected")).toMatchObject({ word: "Collected", symbol: "✓", tone: "neutral" });
    expect(["partial", "unavailable", "failed"].map((s) => scopeStateWords(s as "partial").tone)).toEqual(["warn", "warn", "bad"]);
    expect(scopeStateWords("running").tone).toBe("neutral");
    expect(verdictWords("complete").tone).toBe("neutral");
  });

  it("tells a visible symbol where the application had one", () => {
    expect(statusOf("completeness", "partial").symbol).toBe("◐");
    expect(statusOf("scopeState", "failed").symbol).toBe("✕");
  });
});

describe("a value the dictionary does not know", () => {
  it("is a warning that shows the raw value, never quietly fine", () => {
    expect(statusOf("severity", "catastrophic")).toEqual({ tone: "warning", label: "catastrophic", symbol: "?" });
    expect(statusOf("verdict", "toString").tone).toBe("warning");
  });
});

describe("the legacy class suffixes", () => {
  it("map every tone", () => {
    expect(LEGACY_TONE).toEqual({ danger: "bad", warning: "warn", success: "ok", neutral: "neutral", info: "info" });
  });
});
