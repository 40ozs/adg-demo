/**
 * The browser's development sign-in gives up after 90 s, counting the whole response (owner decision 05).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SIGN_IN_TIMEOUT_DETAIL, SIGN_IN_TIMEOUT_MS, signIn, signInAs } from "@/lib/auth/sign-in";

/** A request that never answers, but stops when its signal aborts, as a browser fetch does. */
function neverAnswers(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError"))));
}

const fetchSpy = vi.fn();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fetchSpy.mockReset();
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the 90 s sign-in limit", () => {
  it("is 90 s", () => {
    expect(SIGN_IN_TIMEOUT_MS).toBe(90_000);
  });

  it("a request with no answer ends at 90 s as a plain refusal, not before", async () => {
    fetchSpy.mockImplementation((_url: string, init: RequestInit) => neverAnswers(init.signal));
    let outcome: Awaited<ReturnType<typeof signIn>> | undefined;
    void signIn("viewer").then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(SIGN_IN_TIMEOUT_MS - 1);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual({ ok: false, status: 0, detail: SIGN_IN_TIMEOUT_DETAIL });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("covers the whole response: headers that arrive with a body that never ends still time out", async () => {
    fetchSpy.mockImplementation((_url: string, init: RequestInit) =>
      Promise.resolve({ ok: true, status: 200, text: () => neverAnswers(init.signal) } as unknown as Response),
    );
    const pending = signIn("viewer");
    await vi.advanceTimersByTimeAsync(SIGN_IN_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ ok: false, status: 0, detail: SIGN_IN_TIMEOUT_DETAIL });
  });

  it("a prompt answer clears the timer and is unchanged", async () => {
    fetchSpy.mockResolvedValue(Response.json({ principal: {} }));
    await expect(signIn("viewer")).resolves.toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
    fetchSpy.mockResolvedValue(Response.json({ detail: "Choose an account to sign in as." }, { status: 400 }));
    await expect(signIn("viewer")).resolves.toEqual({ ok: false, status: 400, detail: "Choose an account to sign in as." });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("any other failure is still thrown, as before", async () => {
    fetchSpy.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(signIn("viewer")).rejects.toThrow("Failed to fetch");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the account picker and Start over get the plain sentence, never the browser's abort text", async () => {
    fetchSpy.mockImplementation((_url: string, init: RequestInit) => neverAnswers(init.signal));
    const pending = signInAs("viewer");
    await vi.advanceTimersByTimeAsync(SIGN_IN_TIMEOUT_MS);
    await expect(pending).resolves.toBe(SIGN_IN_TIMEOUT_DETAIL);
  });
});
