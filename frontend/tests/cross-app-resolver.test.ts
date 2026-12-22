/**
 * P15: the cross-app link resolver must refuse by default (ADG@2.2.0 vs OGWA@2.1.0, digests
 * differ) and must permit once -- and only once -- the two pins' digests actually match. Also
 * covers every refusal path the resolver names: unavailable projection, ambiguous, related,
 * incompatible dataset, and an unverified destination app (CSW).
 */

import { describe, expect, it } from "vitest";

import type { EbmEntityReference } from "@/lib/ebm-contracts.generated";
import type { ProjectionPin } from "@/lib/cross-app/projection-pins";
import { resolveCrossAppLink } from "@/lib/cross-app/resolver";

const DATASET = { contract_version: "0.2.0", dataset: "synthetic-enterprise-world", projection: "adg@0.4.0" };

function exactRef(canonicalId = "per_5D61066400NP"): EbmEntityReference {
  return { resolution: "exact", canonical_id: canonicalId, kind: "person", dataset: DATASET };
}

const buildHref = (canonicalId: string) => `/cross-app/ogwa/${encodeURIComponent(canonicalId)}`;

describe("resolveCrossAppLink -- current (real) pins", () => {
  it("refuses: ADG and OGWA pin different Synthetic Enterprise digests", () => {
    const decision = resolveCrossAppLink(exactRef(), "ogwa", buildHref);

    expect(decision.enabled).toBe(false);
    expect(decision.href).toBeNull();
    expect(decision.reason).toMatch(/2\.2\.0/);
    expect(decision.reason).toMatch(/2\.1\.0/);
    expect(decision.reason).toMatch(/projections differ/);
  });

  it("refuses CSW: its pin was never independently verified", () => {
    const decision = resolveCrossAppLink(exactRef(), "csw", buildHref);

    expect(decision.enabled).toBe(false);
    expect(decision.reason).toMatch(/not been independently verified/);
  });
});

describe("resolveCrossAppLink -- would permit once the pins actually match", () => {
  const MATCHING_DIGEST = "e9cfb2448f5b66be6a4feb3901906c200af7800db6871012d65fc59b8f305159";
  const matchingPins: Record<"adg" | "ogwa" | "csw", ProjectionPin | null> = {
    adg: {
      application: "adg",
      dataset: "synthetic-enterprise-world",
      dataset_version: "2.2.0",
      projection: "adg@0.4.0",
      canonical_digest: MATCHING_DIGEST,
    },
    ogwa: {
      application: "ogwa",
      dataset: "synthetic-enterprise-world",
      dataset_version: "2.2.0",
      projection: "ogwa@0.4.0",
      canonical_digest: MATCHING_DIGEST,
    },
    csw: null,
  };

  it("enables the link and builds its href from the canonical id, once digests match", () => {
    const decision = resolveCrossAppLink(exactRef("per_5D61066400NP"), "ogwa", buildHref, matchingPins);

    expect(decision.enabled).toBe(true);
    expect(decision.href).toBe("/cross-app/ogwa/per_5D61066400NP");
    expect(decision.reason).toMatch(/shares this deployment/);
  });

  it("never matches by name or email -- the function has no such parameter", () => {
    // Type-level guarantee: EbmEntityReference carries no name/email field at all, and
    // resolveCrossAppLink's signature accepts only the reference, the destination app, and
    // an href builder keyed on canonical_id. There is nothing else it could match on.
    const decision = resolveCrossAppLink(exactRef("per_5D61066400NP"), "ogwa", buildHref, matchingPins);
    expect(decision.href).toContain("per_5D61066400NP");
  });
});

describe("resolveCrossAppLink -- unavailable, ambiguous, related and incompatible refs", () => {
  it("refuses a reference with no canonical id, naming the API's own reason", () => {
    const ref: EbmEntityReference = {
      resolution: "unavailable_projection",
      reason: "ADG's file estate is ADG-owned; the projection carries no file-system objects.",
      dataset: DATASET,
    };

    const decision = resolveCrossAppLink(ref, "ogwa", buildHref);

    expect(decision.enabled).toBe(false);
    expect(decision.reason).toBe(ref.reason);
  });

  it("refuses an ambiguous reference rather than guessing a candidate", () => {
    const ref: EbmEntityReference = {
      resolution: "ambiguous",
      candidates: ["per_AAA", "per_BBB"],
      dataset: DATASET,
    };

    const decision = resolveCrossAppLink(ref, "ogwa", buildHref);

    expect(decision.enabled).toBe(false);
    expect(decision.reason).toMatch(/2 canonical ids/);
    expect(decision.reason).toMatch(/will not guess/);
  });

  it("refuses a 'related' reference: it names a relationship, not an entity", () => {
    const ref: EbmEntityReference = {
      resolution: "related",
      related_via: { relationship_id: "rel_1", relationship_kind: "ownership", target_canonical_id: "acc_1" },
      dataset: DATASET,
    };

    const decision = resolveCrossAppLink(ref, "ogwa", buildHref);

    expect(decision.enabled).toBe(false);
    expect(decision.reason).toMatch(/relationship/);
  });

  it("refuses an incompatible-dataset reference without trusting its canonical id across versions", () => {
    const ref: EbmEntityReference = {
      resolution: "incompatible_dataset",
      consumer_dataset: "synthetic-enterprise-world@2.1.0",
      dataset: DATASET,
    };

    const decision = resolveCrossAppLink(ref, "ogwa", buildHref);

    expect(decision.enabled).toBe(false);
    expect(decision.reason).toMatch(/withheld/);
  });

  it("refuses an exact reference that somehow carries no canonical id", () => {
    const ref: EbmEntityReference = { resolution: "exact", dataset: DATASET } as EbmEntityReference;

    const decision = resolveCrossAppLink(ref, "ogwa", buildHref);

    expect(decision.enabled).toBe(false);
  });
});
