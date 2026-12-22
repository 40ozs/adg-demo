import type { JSX } from "react";
import Link from "next/link";

import type { EbmEntityReference } from "@/lib/ebm-contracts.generated";
import { resolveCrossAppLink, type CrossAppApplication } from "@/lib/cross-app/resolver";

const APP_LABEL: Record<CrossAppApplication, string> = { adg: "ADG", ogwa: "OGWA", csw: "CSW" };

/**
 * P15: a link into another application for the same canonical entity, or a truthful disabled
 * fallback naming exactly why it is not offered. Never hidden -- a reader should be able to
 * see that a cross-app view of this person exists in principle and learn why it is not
 * reachable today, the same way `DemoPolicySummary` names the reason beside every
 * `unavailable` mutation rather than omitting the row.
 */
export function CrossAppLink({
  reference,
  destination,
  buildHref,
  sharedReason,
  sharedReasonId,
}: {
  reference: EbmEntityReference;
  destination: CrossAppApplication;
  /** Only ever called when the resolver enables the link. */
  buildHref: (canonicalId: string) => string;
  /** The reason a caller has already stated once for a whole list, with the id of the element
   * stating it. A refusal matching it renders short and points at that one statement instead of
   * repeating a sentence under every row -- the reason here is a deployment-wide projection fact,
   * identical for every entity, and repeating it drowns the scenario content it annotates. Any
   * refusal that does NOT match is still spelled out in full, so a different reason can never be
   * silently absorbed into the shared one. */
  sharedReason?: string;
  sharedReasonId?: string;
}): JSX.Element {
  const decision = resolveCrossAppLink(reference, destination, buildHref);
  const label = `View in ${APP_LABEL[destination]}`;

  if (decision.enabled && decision.href !== null) {
    return <Link href={decision.href}>{label}</Link>;
  }
  if (sharedReason !== undefined && sharedReasonId !== undefined && decision.reason === sharedReason) {
    return (
      <span className="muted cross-app-link-disabled" aria-disabled="true" aria-describedby={sharedReasonId}>
        {label} (not available)
      </span>
    );
  }
  return (
    <span className="muted cross-app-link-disabled" aria-disabled="true">
      {label} (not available — {decision.reason})
    </span>
  );
}
