/**
 * One address per origin: `localhost` and `127.0.0.1` reach the same server but are different browser origins, so a
 * cookie set on one is invisible on the other and the origin check (`lib/auth/origin.ts`, which compares `Origin` with
 * `ADG_WEB_URL`) refuses a sign-in from the one that is not configured. Sending people to the address the deployment is
 * configured for makes that predictable instead of a silent "signed in, still signed out".
 *
 * It acts only between loopback names (and only on GET/HEAD): a real deployment's `Host` header is whatever its proxy sends
 * and must never cause anything, so a non-loopback configuration returns before Host is even read. It answers with a page
 * that names the configured address (see `openElsewhere`), not a redirect. It does not touch the allowed origin:
 * `ADG_WEB_URL` stays the one and only origin the API routes accept.
 */
import { NextResponse, type NextRequest } from "next/server";

import { resolveAppUrl } from "@/lib/config";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** True when the path could be read as an authority by something downstream: `//host`, or a backslash, raw or decoded. */
function hostLike(pathname: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true; // malformed escapes: not a path to build a redirect from
  }
  return [pathname, decoded].some((p) => p.startsWith("//") || p.includes("\\"));
}

/** The configured address to send this request to, or null when it is already on it (or not a loopback alias of it). */
export function canonicalRedirect(requestUrl: URL, method: string, appUrl: string): URL | null {
  if (method !== "GET" && method !== "HEAD") return null;
  const app = new URL(appUrl);
  if (requestUrl.hostname === app.hostname || !LOOPBACK.has(requestUrl.hostname) || !LOOPBACK.has(app.hostname)) return null;
  // Never build a redirect from a path that looks like a host: safety must not rest on the server's own path clean-up.
  if (hostLike(requestUrl.pathname)) return null;
  // A copy of the configured origin with only path and query replaced: a request path such as `//evil.example/x` or
  // `/\evil.example/x` can never change the scheme, host or port (new URL(path, origin) would let it).
  const target = new URL(app.origin);
  target.pathname = requestUrl.pathname;
  target.search = requestUrl.search;
  return target;
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

/**
 * The answer for a request that arrived on a loopback alias: a small page naming the configured address, with a link and a
 * meta refresh. Not a 307: when Next itself listens on the configured host and port (`next dev`), it rewrites an absolute
 * `Location` on its own host to a relative one, and the browser then asks the alias again forever. HTML is not rewritten.
 */
function openElsewhere(target: URL): NextResponse {
  const where = escapeHtml(target.href);
  return new NextResponse(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Open ADG at ${where}</title>` +
      `<meta http-equiv="refresh" content="0;url=${where}"></head><body><main><h1>Open ADG at <a href="${where}">${where}</a></h1>` +
      `<p>This address is not the one ADG is configured for, so sign-in would not work here.</p></main></body></html>`,
    { status: 421, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

export function proxy(request: NextRequest): NextResponse {
  // Outside a loopback configuration this file does nothing, and never reads Host: a real deployment's Host is whatever its
  // proxy sends.
  let appUrl: string;
  let app: URL;
  try {
    appUrl = resolveAppUrl();
    app = new URL(appUrl);
  } catch {
    return NextResponse.next();
  }
  if (!LOOPBACK.has(app.hostname)) return NextResponse.next();
  // The Host header the browser sent, not `request.nextUrl`: a self-hosted Next server rewrites the latter to its own name.
  // A Host that does not parse is nobody's alias: pass the request on, never throw.
  const host = request.headers.get("host");
  let asked: URL;
  try {
    asked = host === null ? request.nextUrl : new URL(request.nextUrl.pathname + request.nextUrl.search, `http://${host}`);
  } catch {
    return NextResponse.next();
  }
  const target = canonicalRedirect(asked, request.method, appUrl);
  return target === null ? NextResponse.next() : openElsewhere(target);
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
