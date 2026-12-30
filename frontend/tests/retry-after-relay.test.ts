/**
 * D1 (ADG-DEMO-ENTRY-01 lane S): a 429 from the demo sign-in limit keeps its Retry-After through the web tier.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { apiRequest } from "@/lib/api/client";
import { relayFailure } from "@/lib/api/relay";

afterEach(() => {
  vi.unstubAllGlobals();
});

function limited(retryAfter: string): Response {
  return Response.json(
    { detail: "Too many sign-ins.", error: { code: "rate_limited", message: "m", request_id: "api-1" } },
    { status: 429, headers: { "Retry-After": retryAfter } },
  );
}

describe("Retry-After on a failure", () => {
  it("is read from the API's answer", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(limited("3")));
    const result = await apiRequest("/auth/dev/login", { method: "POST", body: { username: "viewer" } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure).toMatchObject({ status: 429, retryAfter: "3" });
  });

  it("ignores a value that is not whole seconds", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(limited("Wed, 21 Oct 2026 07:28:00 GMT")));
    const result = await apiRequest("/auth/dev/login", { method: "POST", body: { username: "viewer" } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.retryAfter).toBeUndefined();
  });

  it("is kept by the relay, with the envelope passed through or rewrapped", () => {
    const base = { kind: "invalid_request" as const, status: 429, message: "m", retryAfter: "3" };
    const through = relayFailure({ ...base, envelope: "{}", requestId: "api-1" }, "web-1");
    const rewrapped = relayFailure({ ...base, requestId: "not a valid id!" }, "web-1");
    for (const response of [through, rewrapped]) {
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("3");
    }
    expect(relayFailure({ kind: "not_found", status: 404, message: "m" }, "web-1").headers.get("Retry-After")).toBeNull();
  });
});
