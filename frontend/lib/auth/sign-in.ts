import type { EbmError } from "@/lib/contracts";

/**
 * The browser half of a development sign-in: one same-origin POST to `/api/auth/dev-login`,
 * which keeps its own same-origin check and cookie handling and, on a switch, revokes the token
 * the cookie held (B12, E24). Shared by the account picker, "Explore the demo" and "Start over".
 *
 * @returns null on success, or the refusal to show.
 */
export async function signInAs(username: string): Promise<string | null> {
  const outcome = await signIn(username);
  return outcome.ok ? null : (outcome.detail ?? `Sign-in failed with status ${outcome.status}.`);
}

/**
 * The browser gives up on a development sign-in after this long, counting the whole response (headers and body).
 * Longer than a Render Free cold start (about 60-70 s, an accepted limit), shorter than Cloudflare's ~100 s origin limit.
 */
export const SIGN_IN_TIMEOUT_MS = 90_000;
export const SIGN_IN_TIMEOUT_DETAIL = "The sign-in did not answer within 90 seconds.";

/** The same POST with its status kept, for the caller that words a refusal itself (automatic entry, 429). */
export async function signIn(username: string): Promise<{ ok: true } | { ok: false; status: number; detail: string | null }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, SIGN_IN_TIMEOUT_MS);
  try {
    const response = await fetch("/api/auth/dev-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username }),
      signal: controller.signal,
    });
    // Read the body under the same limit: a response whose body never ends is no answer either.
    const text = await response.text();
    if (response.ok) {
      return { ok: true };
    }
    // The relay answers with the error envelope (C5): `detail` is written for this screen, and
    // `error.message` is the safe fallback when the API's detail is not a sentence.
    let body: Partial<EbmError> = {};
    try {
      body = JSON.parse(text) as Partial<EbmError>;
    } catch {
      // not the envelope: no detail to show
    }
    return { ok: false, status: response.status, detail: typeof body.detail === "string" ? body.detail : (body.error?.message ?? null) };
  } catch (error) {
    // Out of time: an ordinary refusal (status 0), so no caller shows the browser's own abort text.
    if (timedOut) {
      return { ok: false, status: 0, detail: SIGN_IN_TIMEOUT_DETAIL };
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
