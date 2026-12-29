// PORT: copied from CSW frontend/src/components/SuiteSwitcher.tsx @ 0663c96 (sha256 25a6f9236637a314c6078bf1f6f9e621519c8657e344cc68e5ed48cd4258d4e4).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
"use client";

import { ENVIRONMENT_LABELS, SUITE, type SuiteConfig } from "@/lib/suite";

/**
 * "Suite" menu right after the brand (contract §10): names this application first (not a link), states the
 * environment, and lists the same environment's other applications when the build was given their addresses.
 * Separate applications: no shared sign-in is implied and nothing is passed along.
 */
export function SuiteSwitcher({ config = SUITE }: { config?: SuiteConfig }) {
  // A demo build is the demo environment whatever it was configured with: never a link into another tier (review R-8).
  const { environment, targets } = config;
  const label = environment === null ? "Local" : ENVIRONMENT_LABELS[environment];
  return (
    <details className="suite">
      <summary aria-label="EBM suite applications">Suite</summary>
      <div className="suite-menu" role="group" aria-label="EBM suite">
        <p className="muted">
          Separate applications. Each has its own sign-in, roles and data; moving between them grants nothing.
        </p>
        <p className="env-line">
          Environment: <b>{label}</b>
          {targets.length > 0 ? ` · links stay in ${label}` : " · no other applications configured"}
        </p>
        <span className="cur" aria-current="page">
          ADG · Access auditing and governance <span className="muted">(this application)</span>
        </span>
        {targets.map((t) => (
          <a key={t.app} href={t.href} rel="noreferrer noopener">
            {t.label} <span className="muted">{label} · opens its Overview</span>
          </a>
        ))}
      </div>
    </details>
  );
}
