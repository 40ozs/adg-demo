/**
 * P15: each application's pinned Synthetic Enterprise projection, read independently from
 * that application's own vendored manifest -- never queried live. ADG has no network path to
 * another app's API, and none is wanted here: whether two apps' canonical ids mean the same
 * entity is a configuration fact about a dataset repin, not something to ask another server
 * for on every page load.
 *
 * This table is the ONLY place an accepted repin needs to change for `resolveCrossAppLink`
 * to start permitting a link again -- see `../../docs/ebm/B18-repin-2.2.0.md` for ADG's own
 * repin, and the P12-P16 disposition for why OGWA's stays where it is.
 */

export type CrossAppApplication = "adg" | "ogwa" | "csw";

export interface ProjectionPin {
  application: CrossAppApplication;
  dataset: string;
  /** e.g. "2.2.0" -- the `synthetic-enterprise-world` version this pin is of. */
  dataset_version: string;
  /** e.g. "adg@0.4.0" -- the app-specific projection name and version. */
  projection: string;
  /** Full sha256 `canonical_digest` from that app's vendored `manifest.json` / `projection.json`. */
  canonical_digest: string;
}

export const PROJECTION_PINS: Readonly<Record<CrossAppApplication, ProjectionPin | null>> = {
  // backend/vendor/synthetic-enterprise/standard-baseline-2.2.0/manifest.json (this repository).
  adg: {
    application: "adg",
    dataset: "synthetic-enterprise-world",
    dataset_version: "2.2.0",
    projection: "adg@0.4.0",
    canonical_digest: "e9cfb2448f5b66be6a4feb3901906c200af7800db6871012d65fc59b8f305159",
  },
  // OGWA's own vendor/synthetic-enterprise/standard-baseline/manifest.json, independently read
  // 2026-12-18 for the P12-P16 disposition. OGWA's repin to 2.2.0 is EBM-owned and has not
  // happened (B07-1: "does not change b15/locks/pins.json -- OGWA lock stays 2.1.0").
  ogwa: {
    application: "ogwa",
    dataset: "synthetic-enterprise-world",
    dataset_version: "2.1.0",
    projection: "ogwa@0.3.1",
    canonical_digest: "62248ff7658d5fb374811437279ed00114446a0748273eb5d204111b661c83f0",
  },
  // CSW's pin was not independently read in the pass that produced this table ("CSW's
  // projection pin was not read in this pass; it must be checked before any CSW link is
  // enabled" -- P12-P16 disposition). Unknown is not assumed compatible.
  csw: null,
};
