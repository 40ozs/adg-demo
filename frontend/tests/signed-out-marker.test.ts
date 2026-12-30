/** `currentViewer` reports the sign-out marker only on a signed-out answer, and only for the value "1". */
import { beforeEach, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (name in jar.values ? { value: jar.values[name] } : undefined) }) }));
vi.mock("@/lib/api/adg", () => ({ fetchPrincipal: vi.fn(() => Promise.resolve({ ok: false, failure: { kind: "unauthenticated", status: 401, message: "" } })) }));

import { SIGNED_OUT_COOKIE } from "@/lib/auth/session";

beforeEach(() => {
  jar.values = {};
});

describe("the sign-out marker on the viewer", () => {
  it.each([
    [{ [SIGNED_OUT_COOKIE]: "1" }, true],
    [{ [SIGNED_OUT_COOKIE]: "0" }, false],
    [{}, false],
  ])("cookie %j gives markedSignedOut %s", async (cookies, expected) => {
    jar.values = cookies;
    // `cache` memoises per request; a fresh module import per case keeps each case its own request.
    vi.resetModules();
    const { currentViewer: fresh } = await import("@/lib/auth/current");
    expect(await fresh()).toMatchObject({ status: "signed-out", markedSignedOut: expected });
  });
});
