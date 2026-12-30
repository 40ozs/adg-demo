import type { AuthConfig } from "@/lib/contracts";

/**
 * Whether this deployment offers development sign-in: the API says it signs its own tokens AND names its
 * environment exactly "development". The API refuses to start otherwise (production runtime), so this is the web
 * tier agreeing with it, not a second policy. A missing, blank or unknown environment is refused, never defaulted.
 */
export function developmentSignInAvailable(config: Pick<AuthConfig, "development" | "environment">): boolean {
  return config.development && config.environment === "development";
}
