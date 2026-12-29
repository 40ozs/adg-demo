/**
 * Where to send a person after sign-in: the page they asked for, if and only if it is a page inside ADG.
 *
 * The header's Sign in link stores the current path, query and fragment in a short-lived cookie
 * (never in the start URL, which proxies log); the callback validates it here. Anything that is not
 * a plain in-app path gives "/" (Overview): an open redirect after sign-in is a phishing page with
 * ADG's name on it.
 */

export const OIDC_RETURN_COOKIE = "adg_oidc_return";
/** The cookie is sent only to the sign-in routes, never to a page or the API proxy. */
export const OIDC_RETURN_COOKIE_PATH = "/api/auth/oidc";
export const OIDC_RETURN_SECONDS = 300;
/** Fits a cookie with room to spare once percent-encoded; a longer path is not worth returning to. */
export const RETURN_PATH_MAX = 1024;

/** Routes that are not pages a person asked for: a return there is a loop or a probe. */
const NOT_PAGES = new Set(["api", "auth", "login", "health", "_next"]);
// Whitespace, control characters (C0, DEL, C1) and backslash: none belongs in a path, a query or a fragment.
// eslint-disable-next-line no-control-regex -- the control characters are the point
const FORBIDDEN_RAW = /[\s\\\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex -- as above
const FORBIDDEN_DECODED = /[/\\\u0000-\u001f\u007f-\u009f]/;
/** Decoding is repeated to catch %252f and deeper; this many layers is more than any honest link has. */
const MAX_DECODE_LAYERS = 5;

/** Byte-wise percent decoding that never throws, so a lone "%" at a deeper layer is just a "%". */
function decodeOnce(value: string): string {
  return value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** A path segment is safe when no layer of its decoding is a separator, a control character or a dot segment. */
function segmentIsSafe(segment: string, first: boolean): boolean {
  let current = segment;
  for (let layer = 0; layer <= MAX_DECODE_LAYERS; layer += 1) {
    if (FORBIDDEN_DECODED.test(current)) return false;
    if (current === "." || current === "..") return false;
    if (first && NOT_PAGES.has(current.toLowerCase())) return false;
    const next = decodeOnce(current);
    if (next === current) return true;
    current = next;
  }
  return false;
}

/**
 * The path to return to, or "/" when `raw` is not a path inside this app.
 *
 * `appUrl` is the app's own address (ADG_WEB_URL): the result must resolve to its origin.
 */
export function safeReturnPath(raw: string | null | undefined, appUrl: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > RETURN_PATH_MAX) return "/";
  if (raw[0] !== "/" || raw[1] === "/" || FORBIDDEN_RAW.test(raw)) return "/";

  const end = raw.search(/[?#]/);
  const path = end === -1 ? raw : raw.slice(0, end);
  if (path.includes("//")) return "/";
  // In the path, a "%" not followed by two hex digits is malformed encoding, not a literal percent sign.
  if (/%(?![0-9a-f]{2})/i.test(path)) return "/";
  const segments = path.slice(1).split("/");
  if (!segments.every((segment, index) => segmentIsSafe(segment, index === 0))) return "/";

  try {
    const base = new URL(appUrl);
    return new URL(raw, base).origin === base.origin ? raw : "/";
  } catch {
    return "/";
  }
}

/**
 * The `document.cookie` string the header's Sign in link sets when it is clicked.
 *
 * From the Overview the person returns to "/" clean, so a failed sign-in's own `?error=` query is not carried
 * back. shortcut: a path too long to fit a cookie is dropped by the browser and the person lands on Overview.
 */
export function returnCookie(location: Pick<Location, "pathname" | "search" | "hash" | "protocol">): string {
  const path = location.pathname === "/" ? "/" : location.pathname + location.search + location.hash;
  const secure = location.protocol === "https:" ? "; Secure" : "";
  return (
    `${OIDC_RETURN_COOKIE}=${encodeURIComponent(path)}; Path=${OIDC_RETURN_COOKIE_PATH}; ` +
    `Max-Age=${OIDC_RETURN_SECONDS}; SameSite=Lax${secure}`
  );
}
