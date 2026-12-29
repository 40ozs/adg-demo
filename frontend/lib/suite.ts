// PORT: copied from CSW frontend/src/lib/suite.ts @ 0663c96 (sha256 49aff4845d3bc78192ba3eae6edd83d5afc21c630069b1962f095707cf190102).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
/**
 * The suite switcher's targets (design contract §10, gate G-19). A build-time map keyed by environment:
 * `NEXT_PUBLIC_SUITE_ENVIRONMENT` names this build's environment and `NEXT_PUBLIC_SUITE_TARGETS` is JSON such as
 * `{"demo":{"csw":"https://csw.example/","ogwa":"https://ogwa.example/"}}`. Only the entry for this build's own
 * environment is read; an address that is not an absolute https URL to a plain page (no query, fragment or
 * credentials) is dropped; there is no fallback to another environment and no runtime discovery. Nothing here is
 * ever sent to another application: a link carries no token, persona, session or list state.
 */

export const ENVIRONMENTS = ["demo", "development", "staging", "production"] as const;
export type SuiteEnvironment = (typeof ENVIRONMENTS)[number];

export const SUITE_APPS = {
  csw: "CSW · Certificate and Secrets Watch",
  ogwa: "OGWA · Okta Governance",
} as const;
export type SuiteApp = keyof typeof SUITE_APPS;

export interface SuiteTarget {
  readonly app: SuiteApp;
  readonly label: string;
  readonly href: string;
}

export interface SuiteConfig {
  /** null: nothing configured (a local build). */
  readonly environment: SuiteEnvironment | null;
  readonly targets: readonly SuiteTarget[];
}

export const ENVIRONMENT_LABELS: Readonly<Record<SuiteEnvironment, string>> = {
  demo: "Demo",
  development: "Development",
  staging: "Staging",
  production: "Production",
};

/** An address a link may use: absolute https, no credentials, no query, no fragment (not even an empty one). */
export function validTargetUrl(value: unknown): string | null {
  if (typeof value !== "string" || /[?#\\\s]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return null;
  return url.href;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parses and validates the two build-time values; anything malformed yields no targets, never a guess. */
export function parseSuiteConfig(environment: string | undefined, targets: string | undefined): SuiteConfig {
  const env = ENVIRONMENTS.find((e) => e === environment) ?? null;
  if (env === null || !targets) return { environment: env, targets: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(targets);
  } catch {
    return { environment: env, targets: [] };
  }
  const own = isRecord(parsed) ? parsed[env] : undefined;
  if (!isRecord(own)) return { environment: env, targets: [] };
  const found: SuiteTarget[] = [];
  for (const app of Object.keys(SUITE_APPS) as SuiteApp[]) {
    const href = validTargetUrl(own[app]);
    if (href !== null) found.push({ app, label: SUITE_APPS[app], href });
  }
  return { environment: env, targets: found };
}

// Next.js inlines NEXT_PUBLIC_ variables only where they are written out in full.
export const SUITE: SuiteConfig = parseSuiteConfig(
  process.env.NEXT_PUBLIC_SUITE_ENVIRONMENT,
  process.env.NEXT_PUBLIC_SUITE_TARGETS,
);
