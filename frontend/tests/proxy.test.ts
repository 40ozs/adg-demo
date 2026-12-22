/**
 * The backend-for-frontend allow-list, and the traversal that used to defeat it.
 *
 * `/api/adg/*` exists so that the session's access token never reaches the browser. It is a
 * proxy, not a gateway: it adds authentication and nothing else. The allow-list is there so
 * that it can never become a way to reach arbitrary URLs on the API's network from a
 * browser — and a rule with a bypass provides none of that, however narrow the bypass.
 *
 * The bypass was real. Next.js hands a catch-all route its segments already percent-decoded,
 * and `lib/api/client.ts` builds its URL with `new URL()`, which resolves `..` before the
 * request goes out. So `/api/adg/api/v1/..%2F..%2Fauth%2Fconfig` arrived as the segments
 * `["api","v1","..","..","auth","config"]`, passed `startsWith("api/v1/")`, and collapsed to
 * `/auth/config` on the way out: the allow-list was checked against a path that no longer
 * existed by the time it was used.
 *
 * Nothing reachable that way was unguarded — every API path requires a capability and the
 * proxy attaches the caller's own token — so this was never a privilege escalation. It was a
 * control that did not hold, which is worth fixing on its own terms.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as proxy from "@/app/api/adg/[...path]/route";
import { apiRequest } from "@/lib/api/client";
import { ALLOWED_PREFIXES, proxyTarget } from "@/lib/api/proxy";
import { currentSession } from "@/lib/auth/current";
import type { EbmError } from "@/lib/contracts";

describe("what the proxy forwards", () => {
  it("forwards the versioned API", () => {
    expect(proxyTarget(["api", "v1", "servers"])).toBe("api/v1/servers");
    expect(proxyTarget(["api", "v1", "collection", "operations"])).toBe(
      "api/v1/collection/operations",
    );
  });

  it("forwards the caller's own identity endpoint", () => {
    expect(proxyTarget(["auth", "me"])).toBe("auth/me");
  });

  it("keeps a share key, which carries a pipe and no separator", () => {
    expect(proxyTarget(["api", "v1", "shares", "fs01|finance"])).toBe(
      "api/v1/shares/fs01|finance",
    );
  });

  it("refuses a UNC resource key, because a backslash is a separator here", () => {
    // Not an arbitrary restriction, and worth its own test so that nobody relaxes it.
    // `new URL()` rewrites a backslash to a forward slash in the path of an http: URL, so a
    // segment carrying one escapes exactly as a `/` would. The consequence is that a
    // directory cannot be addressed through this proxy as a path segment at all —
    // percent-encoding does not help, because Next.js decodes each segment before the rule
    // sees it and the raw backslash goes back into the URL string.
    //
    // Nothing calls the proxy today; every page fetches server-side, where the key is
    // encoded once and never decoded again. Whoever adds the first browser-side call for a
    // directory needs a query parameter, not a path segment.
    expect(proxyTarget(["api", "v1", "resources", "\\\\fs01\\finance"])).toBeNull();
  });
});

describe("what the proxy refuses", () => {
  it("refuses a path outside the allow-list", () => {
    expect(proxyTarget(["auth", "dev", "login"])).toBeNull();
    expect(proxyTarget(["openapi.json"])).toBeNull();
    expect(proxyTarget(["health", "ready"])).toBeNull();
  });

  it("refuses an empty request", () => {
    expect(proxyTarget([])).toBeNull();
  });

  it("refuses a parent-directory segment, which is the bypass", () => {
    // The regression. Every one of these passes a naive prefix test and resolves, in the
    // URL the client actually builds, to something the allow-list does not cover.
    expect(proxyTarget(["api", "v1", "..", "..", "auth", "config"])).toBeNull();
    expect(proxyTarget(["api", "v1", "..", "openapi.json"])).toBeNull();
    expect(proxyTarget(["api", "v1", "servers", "..", "..", "..", "version"])).toBeNull();
  });

  it("refuses a current-directory segment too", () => {
    // Harmless on its own and part of every traversal that is not.
    expect(proxyTarget(["api", "v1", ".", "servers"])).toBeNull();
  });

  it("refuses an empty segment, which a double slash produces", () => {
    expect(proxyTarget(["api", "v1", "", "servers"])).toBeNull();
  });

  it("refuses a separator hidden inside one segment", () => {
    // `%2F` and `%5C` decode to separators before this function ever sees them, so a single
    // segment can carry a whole path. Checking the joined string alone would miss it.
    expect(proxyTarget(["api", "v1", "../../auth/config"])).toBeNull();
    expect(proxyTarget(["api", "v1", "..\\..\\auth"])).toBeNull();
  });

  it("refuses a segment that would make the joined path look allowed", () => {
    // The prefix test passes on the joined string; the check has to be on the segments.
    expect(proxyTarget(["api/v1/servers"])).toBeNull();
  });
});

describe("the allow-list itself", () => {
  it("covers the two prefixes the browser needs and no more", () => {
    // Growing this list is a deliberate act. Every entry is another surface the browser can
    // reach through a server-side credential.
    expect([...ALLOWED_PREFIXES]).toEqual(["api/v1/", "auth/me"]);
  });

  it("does not admit a path that merely starts with an allowed word", () => {
    expect(proxyTarget(["api", "v2", "servers"])).toBeNull();
  });

  it("matches an entry with no trailing slash exactly, not as a prefix", () => {
    // `auth/me` admits only itself. Matched as a bare prefix — which it was — it also
    // admitted `auth/mercy` and anything else beginning with those seven characters.
    // Nothing like that exists on the API, which is exactly why it would have gone
    // unnoticed until something did.
    expect(proxyTarget(["auth", "me"])).toBe("auth/me");
    expect(proxyTarget(["auth", "mercy"])).toBeNull();
    expect(proxyTarget(["auth", "me", "tokens"])).toBeNull();
  });
});

/*
 * B17 (C5/C6): what the proxy answers, as distinct from where it forwards. An upstream
 * envelope passes through byte for byte with its status and its own X-Request-ID; repeated
 * query values survive; and every failure that starts here is an envelope whose id is valid.
 */

vi.mock("@/lib/auth/current", () => ({ currentSession: vi.fn() }));

const SESSION = { accessToken: "t", expiresAt: "2099-01-01T00:00:00Z", mode: "development" as const };
const ID = /^[A-Za-z0-9_-]{1,64}$/;

function proxied(path: string, init: RequestInit = {}): Promise<Response> {
  const segments = new URL(`http://app${path}`).pathname.split("/").slice(3);
  return proxy.GET(new Request(`http://app${path}`, init), {
    params: Promise.resolve({ path: segments }),
  });
}

async function expectEnvelope(response: Response, status: number, code: string): Promise<void> {
  const body = (await response.json()) as EbmError;
  const id = response.headers.get("X-Request-ID");
  expect(response.status).toBe(status);
  expect(body.error.code).toBe(code);
  expect(body.error.message).not.toBe("");
  expect(id).toMatch(ID);
  expect(body.error.request_id).toBe(id);
}

describe("what the proxy answers", () => {
  const upstream = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubEnv("ADG_INTERNAL_API_URL", "http://api.test");
    vi.stubGlobal("fetch", upstream);
    vi.mocked(currentSession).mockResolvedValue(SESSION);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    upstream.mockReset();
  });

  it("keeps every value of a repeated query parameter", async () => {
    upstream.mockResolvedValue(Response.json({ items: [] }));

    await proxied("/api/adg/api/v1/risks/findings?severity=high&severity=critical&limit=5");

    const sent = new URL(String(upstream.mock.calls[0][0]));
    expect(sent.searchParams.getAll("severity")).toEqual(["high", "critical"]);
    expect(sent.searchParams.get("limit")).toBe("5");
  });

  it("passes an upstream envelope through byte for byte, with its status and id", async () => {
    const raw =
      '{"detail":"No scan run x.","error":{"code":"not_found",' +
      '"message":"The requested resource was not found.","request_id":"upstream-id-1"}}';
    upstream.mockResolvedValue(
      new Response(raw, {
        status: 404,
        headers: { "Content-Type": "application/json", "X-Request-ID": "upstream-id-1" },
      }),
    );

    const response = await proxied("/api/adg/api/v1/scan-runs/x");

    expect(response.status).toBe(404);
    expect(response.headers.get("X-Request-ID")).toBe("upstream-id-1");
    expect(await response.text()).toBe(raw);
  });

  it("forwards a valid inbound id and returns the API's id with the data", async () => {
    // Different ids on purpose: the answer carries the id the API logged, whatever was sent.
    upstream.mockResolvedValue(
      Response.json({ items: [] }, { headers: { "X-Request-ID": "api-id-2" } }),
    );

    const response = await proxied("/api/adg/api/v1/servers", {
      headers: { "X-Request-ID": "caller-id" },
    });

    const sent = upstream.mock.calls[0][1]?.headers as Record<string, string>;
    expect(sent["X-Request-ID"]).toBe("caller-id");
    expect(response.headers.get("X-Request-ID")).toBe("api-id-2");
  });

  it("never forwards an inbound id it has not validated", async () => {
    upstream.mockResolvedValue(Response.json({ items: [] }));

    await proxied("/api/adg/api/v1/servers", { headers: { "X-Request-ID": "bad id; drop" } });

    const sent = upstream.mock.calls[0][1]?.headers as Record<string, string>;
    expect(sent["X-Request-ID"]).toMatch(ID);
    expect(sent["X-Request-ID"]).not.toBe("bad id; drop");
  });

  it("answers 504 upstream_timeout when the API outlives the deadline", async () => {
    upstream.mockRejectedValue(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    await expectEnvelope(await proxied("/api/adg/api/v1/servers"), 504, "upstream_timeout");
  });

  it("answers 502 upstream_unreachable when the API never answers", async () => {
    upstream.mockRejectedValue(new TypeError("fetch failed"));
    await expectEnvelope(await proxied("/api/adg/api/v1/servers"), 502, "upstream_unreachable");
  });

  it("wraps an upstream error that is not an envelope, keeping its status and detail", async () => {
    upstream.mockResolvedValue(new Response("Bad Gateway", { status: 502 }));
    await expectEnvelope(await proxied("/api/adg/api/v1/servers"), 502, "internal_error");
  });

  it("never adopts an inbound id longer than 64 characters", async () => {
    // Review R1: the bound is part of C6, not only the alphabet.
    upstream.mockResolvedValue(Response.json({ items: [] }));
    const long = "a".repeat(65);

    await proxied("/api/adg/api/v1/servers", { headers: { "X-Request-ID": long } });
    await proxied("/api/adg/api/v1/servers", { headers: { "X-Request-ID": "b".repeat(64) } });

    const sent = upstream.mock.calls.map((call) => (call[1]?.headers as Record<string, string>)["X-Request-ID"]);
    expect(sent[0]).toMatch(ID);
    expect(sent[0]).not.toBe(long);
    expect(sent[1]).toBe("b".repeat(64));
  });

  it("maps an upstream 503 that is not an envelope to service_unavailable", async () => {
    // Review R4: the status table, not the 5xx fallback.
    upstream.mockResolvedValue(new Response("Service Unavailable", { status: 503 }));
    await expectEnvelope(await proxied("/api/adg/api/v1/servers"), 503, "service_unavailable");
  });

  it("answers an unreadable upstream 2xx as a bad gateway with constant text", async () => {
    // Review m2: never a 200 carrying an envelope, never the parser's message or the body.
    upstream.mockResolvedValue(new Response("<html>oops</html>", { status: 200 }));

    const response = await proxied("/api/adg/api/v1/servers");
    const text = await response.clone().text();

    await expectEnvelope(response, 502, "upstream_unreachable");
    expect(text).not.toContain("oops");
    expect(text).not.toMatch(/JSON|token/i);
  });

  it("wraps an upstream envelope whose id breaks C6 under its own id", async () => {
    // Review n3: an id the API could never have sent is not echoed as a header.
    for (const bad of ["not valid id", "c".repeat(65)]) {
      upstream.mockResolvedValueOnce(
        Response.json(
          { detail: "Conflict.", error: { code: "conflict", message: "m", request_id: bad } },
          { status: 409, headers: { "X-Request-ID": bad } },
        ),
      );
      const response = await proxied("/api/adg/api/v1/servers", {
        headers: { "X-Request-ID": "caller-id" },
      });
      expect(response.headers.get("X-Request-ID")).toBe("caller-id");
      await expectEnvelope(response, 409, "conflict");
    }
  });

  it("keeps the envelope's own code when it rewraps one (delta review nit 3)", async () => {
    upstream.mockResolvedValue(
      Response.json(
        { detail: "Too long.", error: { code: "query_timeout", message: "m", request_id: "bad id" } },
        { status: 503 },
      ),
    );
    const response = await proxied("/api/adg/api/v1/servers", {
      headers: { "X-Request-ID": "caller-id" },
    });
    expect(response.headers.get("X-Request-ID")).toBe("caller-id");
    await expectEnvelope(response, 503, "query_timeout");
  });

  it("answers data under its own id when the API's id breaks C6", async () => {
    upstream.mockResolvedValue(
      Response.json({ items: [] }, { headers: { "X-Request-ID": "not valid id" } }),
    );
    const response = await proxied("/api/adg/api/v1/servers", {
      headers: { "X-Request-ID": "caller-id" },
    });
    expect(response.headers.get("X-Request-ID")).toBe("caller-id");
  });

  it("answers its own refusals with the envelope", async () => {
    await expectEnvelope(await proxied("/api/adg/openapi.json"), 404, "not_found");
    vi.mocked(currentSession).mockResolvedValue(null);
    await expectEnvelope(await proxied("/api/adg/api/v1/servers"), 401, "unauthenticated");
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("the API's own deadline", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is a timeout, not an outage, and keeps the envelope's code and id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json(
          {
            detail: "The request took too long and was stopped.",
            error: { code: "query_timeout", message: "m", request_id: "api-1" },
          },
          { status: 503 },
        ),
      ),
    );

    const result = await apiRequest("/api/v1/servers");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure).toMatchObject({
        kind: "timeout",
        status: 503,
        code: "query_timeout",
        requestId: "api-1",
        detail: "The request took too long and was stopped.",
      });
    }
  });
});
