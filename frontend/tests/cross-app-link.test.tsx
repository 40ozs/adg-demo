// @vitest-environment jsdom
/**
 * P15's visible surface: `CrossAppLink` must render a truthful disabled state (never hidden,
 * never a plain enabled link) at the current, real projection pins, and `indexEntityRefsBySid`
 * must index only ADG's own entity references, by sid.
 */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { CrossAppLink } from "@/components/CrossAppLink";
import type { EbmEntityReference, EbmScenario } from "@/lib/ebm-contracts.generated";
import { indexEntityRefsBySid } from "@/lib/cross-app/resolver";

const DATASET = { contract_version: "0.2.0", dataset: "synthetic-enterprise-world", projection: "adg@0.4.0" };

describe("CrossAppLink", () => {
  it("renders disabled, with the real reason, at the current (differing) projection pins", () => {
    const reference: EbmEntityReference = {
      resolution: "exact",
      canonical_id: "per_5D61066400NP",
      kind: "person",
      dataset: DATASET,
    };

    render(
      <CrossAppLink reference={reference} destination="ogwa" buildHref={(id) => `/x/${id}`} />,
    );

    expect(screen.queryByRole("link")).toBeNull();
    const fallback = screen.getByText(/View in OGWA/);
    expect(fallback).toHaveAttribute("aria-disabled", "true");
    expect(fallback.textContent).toMatch(/projections differ/);
  });

  it("never hides an unavailable reference -- it names the API's own reason instead", () => {
    const reference: EbmEntityReference = {
      resolution: "unavailable_projection",
      reason: "ADG's file estate is ADG-owned data.",
      dataset: null,
    };

    render(<CrossAppLink reference={reference} destination="ogwa" buildHref={(id) => `/x/${id}`} />);

    expect(screen.getByText(/ADG's file estate is ADG-owned data/)).toBeInTheDocument();
  });
});

describe("indexEntityRefsBySid", () => {
  it("indexes an ADG entity reference by its own sid", () => {
    const scenario: Pick<EbmScenario, "entities"> = {
      entities: [
        {
          resolution: "exact",
          canonical_id: "per_1",
          kind: "person",
          app_local: { application: "adg", id: "S-1-5-21-1", type: "person_sid" },
          dataset: DATASET,
        },
      ],
    };

    const bySid = indexEntityRefsBySid([scenario]);

    expect(bySid.get("S-1-5-21-1")?.canonical_id).toBe("per_1");
  });

  it("indexes nothing for a reference with no app_local, or one from another app", () => {
    const scenario: Pick<EbmScenario, "entities"> = {
      entities: [
        { resolution: "unavailable_projection", reason: "x", dataset: null },
        {
          resolution: "exact",
          canonical_id: "foo",
          kind: "person",
          app_local: { application: "ogwa", id: "okta-1", type: "person" },
          dataset: DATASET,
        },
      ],
    };

    expect(indexEntityRefsBySid([scenario]).size).toBe(0);
  });
});
