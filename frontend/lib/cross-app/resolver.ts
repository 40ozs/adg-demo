/**
 * P15: the cross-app link resolver.
 *
 * Given a canonical entity reference ADG already holds (`EbmEntityReference`, ebm-contracts
 * C15 -- `GET /api/v1/demo/scenarios`) and a destination application, decides whether a link
 * into that application for the *same* entity may be shown, and why. Every refusal names a
 * specific, accurate reason; nothing is ever hidden instead of disabled, and nothing is ever
 * enabled on a guess.
 *
 * Canonical identifiers only. This function never takes a name, email or display string as
 * input, and never will: ADG-WIDE CANONICAL-MODEL doctrine is that a cross-app relationship
 * is established by a shared canonical id under a shared projection, or not at all.
 */

import type { EbmEntityReference } from "@/lib/ebm-contracts.generated";
import { PROJECTION_PINS, type CrossAppApplication, type ProjectionPin } from "./projection-pins";

export interface CrossAppLinkDecision {
  enabled: boolean;
  /** Always present: why the link is enabled, or why it is not. */
  reason: string;
  /** Only when `enabled`. */
  href: string | null;
}

const APP_LABEL: Record<CrossAppApplication, string> = { adg: "ADG", ogwa: "OGWA", csw: "CSW" };

function shortDigest(digest: string): string {
  return `${digest.slice(0, 12)}…`;
}

function refuse(reason: string): CrossAppLinkDecision {
  return { enabled: false, href: null, reason };
}

/**
 * `source` is always a reference ADG itself produced (this resolver answers "can I link
 * *out* from here"), so the comparison is always against `pins.adg` -- never the reference's
 * own embedded `dataset`, which names the dataset the reference was built from and may be
 * older than this deployment's current pin.
 */
export function resolveCrossAppLink(
  source: EbmEntityReference,
  destination: CrossAppApplication,
  buildHref: (canonicalId: string) => string,
  pins: Readonly<Record<CrossAppApplication, ProjectionPin | null>> = PROJECTION_PINS,
): CrossAppLinkDecision {
  if (source.resolution === "unavailable_projection") {
    return refuse(
      source.reason ?? "This object carries no canonical identifier in this deployment's projection.",
    );
  }
  if (source.resolution === "ambiguous") {
    const count = source.candidates?.length;
    return refuse(
      `${count ? `${count} canonical ids` : "Several canonical ids"} match this object; ADG will not guess which one it is.`,
    );
  }
  if (source.resolution === "incompatible_dataset") {
    return refuse(
      "This reference was read against a different dataset than this deployment pins, so its canonical id was withheld rather than trusted across versions.",
    );
  }
  if (source.resolution === "related") {
    return refuse("This reference names a relationship to another entity, not an entity with its own canonical id.");
  }
  // resolution === "exact" from here; the generated type still allows canonical_id to be
  // absent (it is optional on the shared shape), so this stays an explicit check rather
  // than a cast.
  if (source.canonical_id === undefined) {
    return refuse("This reference has no canonical id to link from.");
  }

  const destinationPin = pins[destination];
  if (destinationPin === null) {
    return refuse(
      `${APP_LABEL[destination]}'s Synthetic Enterprise projection has not been independently verified for this deployment; compatibility is unknown, so the link stays disabled.`,
    );
  }
  const sourcePin = pins.adg;
  if (sourcePin === null) {
    return refuse("This deployment's own projection pin is not recorded, so no cross-app compatibility can be established.");
  }
  if (sourcePin.canonical_digest !== destinationPin.canonical_digest) {
    return refuse(
      `${APP_LABEL[destination]} pins Synthetic Enterprise ${destinationPin.dataset_version} (digest ${shortDigest(destinationPin.canonical_digest)}); this deployment pins ${sourcePin.dataset_version} (digest ${shortDigest(sourcePin.canonical_digest)}). The projections differ, so the same canonical id is not established to mean the same entity in both apps. This re-evaluates automatically once an accepted repin makes the two digests equal.`,
    );
  }
  return {
    enabled: true,
    href: buildHref(source.canonical_id),
    reason: `${APP_LABEL[destination]} shares this deployment's Synthetic Enterprise projection (${sourcePin.dataset_version}, digest ${shortDigest(sourcePin.canonical_digest)}).`,
  };
}

export type { CrossAppApplication } from "./projection-pins";

/**
 * Indexes `GET /api/v1/demo/scenarios`' entity references by the sid ADG itself knows them by
 * (`app_local.id`, when `app_local.application === "adg"`), so a scenario subject already
 * rendered from `GET /api/v1/demo` can be looked up by that same sid. Only ADG's own
 * references are indexed; a scenario's `entities` array carries nothing from another app.
 */
export function indexEntityRefsBySid(
  scenarios: readonly { entities: readonly EbmEntityReference[] }[],
): Map<string, EbmEntityReference> {
  const bySid = new Map<string, EbmEntityReference>();
  for (const scenario of scenarios) {
    for (const entity of scenario.entities) {
      const sid = entity.app_local?.application === "adg" ? entity.app_local.id : undefined;
      if (sid !== undefined && !bySid.has(sid)) {
        bySid.set(sid, entity);
      }
    }
  }
  return bySid;
}
