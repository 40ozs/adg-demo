import type { EbmError } from "@/lib/contracts";

/**
 * The browser half of a development sign-in: one same-origin POST to `/api/auth/dev-login`,
 * which keeps its own same-origin check and cookie handling and, on a switch, revokes the token
 * the cookie held (B12, E24). Shared by the account picker, "Explore the demo" and "Start over".
 *
 * @returns null on success, or the refusal to show.
 */
export async function signInAs(username: string): Promise<string | null> {
  const response = await fetch("/api/auth/dev-login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username }),
  });
  if (response.ok) {
    return null;
  }
  // The relay answers with the error envelope (C5): `detail` is written for this screen, and
  // `error.message` is the safe fallback when the API's detail is not a sentence.
  const body = (await response.json().catch(() => ({}))) as Partial<EbmError>;
  if (typeof body.detail === "string") {
    return body.detail;
  }
  return body.error?.message ?? `Sign-in failed with status ${response.status}.`;
}
