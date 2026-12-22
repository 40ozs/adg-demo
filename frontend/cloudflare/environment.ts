/**
 * What the Cloudflare staging Worker needs to reach the ADG demo's Render service.
 *
 * Render runs both Next.js and the ADG API behind one origin gate (`render/gate.ts`,
 * docs/deployment/cloudflare-demo.md). Their demo configuration (runtime mode, dataset,
 * database, remediation disabled, no collector key) is the Render service's environment, not the
 * Worker's. The Worker holds only where the service is (`ADG_RENDER_ORIGIN`) and the key its gate
 * requires (`ADG_ORIGIN_KEY`). It relays no API answer that the API did not mark as a demo answer
 * (`REQUIRED_RUNTIME_MODE`, routing.ts).
 *
 * Pure: no `cloudflare:*` import, so it is unit-tested in Node (`tests/cloudflare/`).
 */

/** The only runtime mode whose API answers this deployment relays. */
export const REQUIRED_RUNTIME_MODE = "demo";
/** The header the Render service's origin gate checks. */
export const ORIGIN_KEY_HEADER = "X-ADG-Origin-Key";
/** B12F: the visitor's address, from `CF-Connecting-IP`, for the API's revocation partitions. */
export const CLIENT_IP_HEADER = "X-ADG-Client-IP";
/** B12F: proves `CLIENT_IP_HEADER` was written here; the API compares it in constant time. */
export const EDGE_SECRET_HEADER = "X-ADG-Edge-Secret";

/** The Worker's configuration as `wrangler.jsonc` vars, `--var` and secrets give it. */
export interface StagingVariables {
  ADG_RENDER_ORIGIN?: string;
  // Secret.
  ADG_ORIGIN_KEY?: string;
  // Secret, optional (B12F): proves to the API that `X-ADG-Client-IP` came from this Worker. The
  // API's ADG_CLIENT_IP_EDGE_SECRET holds the same value. Unset: sign-ins are unpartitioned.
  ADG_CLIENT_IP_EDGE_SECRET?: string;
}

/** The deployment cannot serve as configured. The message names settings, never values. */
export class StagingConfigurationError extends Error {
  override name = "StagingConfigurationError";
}

export interface OriginUpstream {
  /** `https://<service>.onrender.com`, no path. */
  origin: string;
  key: string;
  /** Sent as `X-ADG-Edge-Secret` beside `X-ADG-Client-IP`; absent when not configured. */
  edgeSecret?: string;
}

/** Plain http is accepted for loopback only: `wrangler dev` against the image run locally. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Where requests go and the key they carry.
 *
 * Throws `StagingConfigurationError` rather than send a request anywhere but an https origin
 * (or a loopback one), or send one the origin gate would refuse anyway.
 */
export function originUpstream(variables: StagingVariables): OriginUpstream {
  const problems: string[] = [];
  let origin = "";
  try {
    const url = new URL(variables.ADG_RENDER_ORIGIN?.trim() ?? "");
    const secure = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
    if (secure && url.pathname === "/" && !url.search && !url.username) {
      origin = url.origin;
    }
  } catch {
    // reported below
  }
  if (!origin) {
    problems.push("ADG_RENDER_ORIGIN must be an https origin with no path");
  }
  const key = variables.ADG_ORIGIN_KEY?.trim() ?? "";
  if (key.length < 32) {
    problems.push("the ADG_ORIGIN_KEY secret must be set (at least 32 characters)");
  }
  const edgeSecret = variables.ADG_CLIENT_IP_EDGE_SECRET?.trim() ?? "";
  if (edgeSecret && edgeSecret.length < 32) {
    problems.push("the ADG_CLIENT_IP_EDGE_SECRET secret, when set, must be at least 32 characters");
  }
  if (problems.length > 0) {
    throw new StagingConfigurationError(`ADG staging cannot reach its origin: ${problems.join("; ")}.`);
  }
  return edgeSecret ? { origin, key, edgeSecret } : { origin, key };
}
