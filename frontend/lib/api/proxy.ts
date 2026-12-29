/**
 * The rule the backend-for-frontend proxy admits a path by.
 *
 * Its own module because a Next.js route file may export only route handlers — and because
 * the rule is worth testing on its own. `app/api/adg/[...path]/route.ts` is the plumbing;
 * this is the decision.
 */

/**
 * Paths the browser may ask for through the proxy.
 *
 * An entry ending in `/` admits everything beneath it; an entry without one must match
 * exactly. The distinction is not cosmetic: matched as a bare prefix, `auth/me` also admits
 * `auth/mercy` and anything else beginning with those seven characters. Nothing like that
 * exists on the API today, which is precisely why it would go unnoticed.
 */
export const ALLOWED_PREFIXES = ["api/v1/", "auth/me"] as const;

/**
 * The API path to forward to, or `null` when this application does not proxy it.
 *
 * **The traversal check is the point of this function, not a formality.** Next.js hands the
 * catch-all route its segments already percent-decoded, and the client builds its URL with
 * `new URL()`, which resolves `..` before the request is sent. So
 * `/api/adg/api/v1/..%2F..%2Fauth%2Fconfig` arrives as the segments
 * `["api","v1","..","..","auth","config"]`, passes a `startsWith("api/v1/")` test, and then
 * collapses to `/auth/config` on the way out — an allow-list defeated by a string
 * comparison against a path that no longer exists by the time it is used.
 *
 * Nothing reachable that way was unguarded: every API path requires a capability and the
 * proxy attaches the caller's own token, so this was never a privilege escalation. It was
 * an allow-list that did not hold, which is its own defect. The reason this handler has one
 * at all is so that it can never become a way to reach arbitrary URLs on the API's network
 * from a browser, and a rule with a bypass provides none of that.
 *
 * **A backslash is data here, and is re-encoded.** A UNC resource key (`\\fs01\finance`, the key every
 * directory in ADG is addressed by) reaches this function as one decoded segment. `new URL()` rewrites a raw
 * backslash in an http: path to `/`, so each segment is percent-encoded again on the way out (`%5C`), exactly as
 * the server-side client encodes a key, and the API decodes it once. A `/` inside a segment is still refused: it
 * is the one separator that would change which segments the path has.
 *
 * Encoded input is checked as it arrived: {@link malformedEncoding} refuses a bad percent escape before anything
 * is decoded, and a decoded control character is refused here.
 */
export function proxyTarget(segments: readonly string[]): string | null {
  if (segments.length === 0) {
    return null;
  }
  for (const segment of segments) {
    // A dot segment, an empty segment, a forward slash or a control character inside one: none can appear in a
    // legitimate ADG path segment, and each is a way to make the joined string say something the final URL does
    // not. (`/` cannot be re-encoded to safety: a decoded `%2F` here already means the caller tried to add a
    // separator.)
    // eslint-disable-next-line no-control-regex
    if (segment === "" || segment === "." || segment === ".." || /[/\x00-\x1f\x7f]/.test(segment)) {
      return null;
    }
  }
  // The allow-list is decided on the decoded segments, which is what the API will see.
  const joined = segments.join("/");
  const allowed = ALLOWED_PREFIXES.some((prefix) =>
    prefix.endsWith("/") ? joined.startsWith(prefix) : joined === prefix,
  );
  return allowed ? segments.map(encodeURIComponent).join("/") : null;
}

/**
 * Whether the path as the browser sent it has a malformed percent escape: a `%` not followed by two hex digits, or
 * escapes that do not decode (an invalid UTF-8 sequence). Checked on the raw pathname, because a framework may
 * quietly leave such a `%` in a segment and a later layer may decode it differently.
 */
export function malformedEncoding(pathname: string): boolean {
  if (/%(?![0-9A-Fa-f]{2})/.test(pathname)) {
    return true;
  }
  try {
    decodeURIComponent(pathname);
    return false;
  } catch {
    return true;
  }
}
