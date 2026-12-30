/**
 * A full OIDC sign-in through the real start and callback handlers, against a local provider.
 *
 * One in-process HTTP server plays both the ADG API (`/auth/config`) and the identity
 * provider (`/authorize`, `/token`). The provider is strict where a real one is: it refuses a
 * scope it does not know with `invalid_scope`, checks `redirect_uri`, and verifies the PKCE
 * S256 challenge against the verifier. No real tenant is contacted.
 */

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import * as callback from "@/app/api/auth/oidc/callback/route";
import * as start from "@/app/api/auth/oidc/start/route";
import { OIDC_STATE_COOKIE, OIDC_VERIFIER_COOKIE } from "@/lib/auth/oidc";
import { OIDC_RETURN_COOKIE } from "@/lib/auth/return-path";
import { SESSION_COOKIE, decodeSession } from "@/lib/auth/session";

const APP = "http://adg.test";
const CLIENT = "11111111-1111-1111-1111-111111111111";
const CALLBACK = `${APP}/api/auth/oidc/callback`;
const ACCESS_TOKEN = "provider-issued-access-token";

let server: Server;
let base = "";
/** The scopes the provider will accept, as the application registration would define them. */
let allowedScopes: string[] = [];
let tokenRequests = 0;
const challenges = new Map<string, string>();

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => resolve(body));
  });
}

function unknownScope(scope: string | null): string | undefined {
  return (scope ?? "").split(" ").find((one) => !allowedScopes.includes(one));
}

beforeAll(async () => {
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", base);
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };

    if (url.pathname === "/auth/config") {
      send(200, {
        mode: "oidc",
        development: false,
        environment: "production",
        issuer: `${base}/issuer`,
        client_id: CLIENT,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        scopes: ["openid", "profile", "email"],
        development_accounts: [],
        roles: [],
      });
    } else if (url.pathname === "/authorize") {
      const params = url.searchParams;
      const redirect = new URL(params.get("redirect_uri") ?? "");
      const bad = unknownScope(params.get("scope"));
      if (redirect.href !== CALLBACK || params.get("client_id") !== CLIENT) {
        send(400, { error: "invalid_request" });
        return;
      }
      if (bad || params.get("code_challenge_method") !== "S256") {
        redirect.searchParams.set("error", "invalid_scope");
        redirect.searchParams.set("error_description", `The scope ${bad} is not valid.`);
      } else {
        const code = `code-${challenges.size + 1}`;
        challenges.set(code, params.get("code_challenge") ?? "");
        redirect.searchParams.set("code", code);
      }
      redirect.searchParams.set("state", params.get("state") ?? "");
      response.writeHead(302, { location: redirect.href });
      response.end();
    } else if (url.pathname === "/token") {
      tokenRequests += 1;
      const form = new URLSearchParams(await readBody(request));
      const challenge = challenges.get(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      const pkceHolds =
        challenge !== undefined &&
        createHash("sha256").update(verifier, "ascii").digest("base64url") === challenge;
      if (form.get("redirect_uri") !== CALLBACK || !pkceHolds) {
        send(400, { error: "invalid_grant" });
      } else if (unknownScope(form.get("scope"))) {
        send(400, { error: "invalid_scope" });
      } else {
        send(200, { access_token: ACCESS_TOKEN, expires_in: 3600, token_type: "Bearer" });
      }
    } else {
      send(404, {});
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  vi.stubEnv("ADG_INTERNAL_API_URL", base);
  vi.stubEnv("ADG_WEB_URL", APP);
  vi.stubEnv("ADG_OIDC_CLIENT_SECRET", "");
  tokenRequests = 0;
  challenges.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Start, then follow the redirect to the provider; return the callback request it sends back. */
async function signIn(requestScopes: string) {
  vi.stubEnv("ADG_OIDC_REQUEST_SCOPES", requestScopes);
  const started = await start.GET(new Request(`${APP}/api/auth/oidc/start`));
  expect(started.status).toBe(307);
  const cookies = Object.fromEntries(started.cookies.getAll().map((c) => [c.name, c.value]));
  const authorized = await fetch(started.headers.get("location") ?? "", { redirect: "manual" });
  return { callbackUrl: authorized.headers.get("location") ?? "", cookies };
}

function callbackWith(callbackUrl: string, cookies: Record<string, string | undefined>) {
  const header = Object.entries(cookies)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  return callback.GET(new Request(callbackUrl, { headers: { cookie: header } }));
}

function expectSignedIn(response: Awaited<ReturnType<typeof callbackWith>>) {
  expect(new URL(response.headers.get("location") ?? "").pathname).toBe("/");
  const session = response.cookies.get(SESSION_COOKIE);
  expect(session?.httpOnly).toBe(true);
  expect(decodeSession(session?.value)).toMatchObject({
    status: "active",
    session: { accessToken: ACCESS_TOKEN, mode: "oidc" },
  });
}

function expectRefused(response: Awaited<ReturnType<typeof callbackWith>>, error: string) {
  const location = new URL(response.headers.get("location") ?? "");
  expect(location.pathname).toBe("/login");
  expect(location.searchParams.get("error")).toBe(error);
  expect(response.cookies.get(SESSION_COOKIE)).toBeUndefined();
}

describe("a full sign-in against a local provider", () => {
  it("Entra: the setting unset asks for the API's .default scope", async () => {
    allowedScopes = ["openid", "profile", "email", `${CLIENT}/.default`];
    const { callbackUrl, cookies } = await signIn("");

    expectSignedIn(await callbackWith(callbackUrl, cookies));
  });

  it("Okta: the setting set sends exactly those scopes", async () => {
    allowedScopes = ["openid", "profile", "email", "adg.access"];
    const { callbackUrl, cookies } = await signIn("openid profile email adg.access");

    expectSignedIn(await callbackWith(callbackUrl, cookies));
  });

  it("AD FS: the setting set sends exactly those scopes", async () => {
    allowedScopes = ["openid", "api://adg/user_impersonation"];
    const { callbackUrl, cookies } = await signIn(" openid   api://adg/user_impersonation ");

    expectSignedIn(await callbackWith(callbackUrl, cookies));
  });

  it("Okta with the setting unset fails with the provider's invalid_scope and no session", async () => {
    allowedScopes = ["openid", "profile", "email", "adg.access"];
    const { callbackUrl, cookies } = await signIn("");
    const response = await callbackWith(callbackUrl, cookies);

    expectRefused(response, "invalid_scope");
    expect(tokenRequests).toBe(0);
  });

  it("still refuses a wrong state, before any token request", async () => {
    allowedScopes = ["openid", "api://adg/user_impersonation"];
    const { callbackUrl, cookies } = await signIn("openid api://adg/user_impersonation");
    const forged = new URL(callbackUrl);
    forged.searchParams.set("state", "someone-elses-state");

    expectRefused(await callbackWith(forged.href, cookies), "state_mismatch");
    expect(tokenRequests).toBe(0);
  });

  it("still refuses a missing verifier", async () => {
    allowedScopes = ["openid", "api://adg/user_impersonation"];
    const { callbackUrl, cookies } = await signIn("openid api://adg/user_impersonation");

    expectRefused(
      await callbackWith(callbackUrl, { ...cookies, [OIDC_VERIFIER_COOKIE]: undefined }),
      "no_verifier",
    );
    expect(tokenRequests).toBe(0);
  });

  it("still refuses a wrong verifier: the provider's PKCE check fails", async () => {
    allowedScopes = ["openid", "api://adg/user_impersonation"];
    const { callbackUrl, cookies } = await signIn("openid api://adg/user_impersonation");

    expect(cookies[OIDC_STATE_COOKIE]).toBeTruthy();
    expectRefused(
      await callbackWith(callbackUrl, { ...cookies, [OIDC_VERIFIER_COOKIE]: "a-different-verifier" }),
      "token_exchange_failed",
    );
    expect(tokenRequests).toBe(1);
  });
});

describe("returning to the page that was asked for", () => {
  const WANTED = "/resources/directory?key=%5C%5Cfs01%5Cfinance#acl";
  const OKTA = "openid profile email adg.access";

  /** A sign-in whose return cookie, as the browser would hold it, is added to what start set. */
  async function signInReturning(value: string | undefined) {
    allowedScopes = ["openid", "profile", "email", "adg.access"];
    const { callbackUrl, cookies } = await signIn(OKTA);
    return { callbackUrl, cookies: { ...cookies, [OIDC_RETURN_COOKIE]: value } };
  }

  function clearsReturnCookie(response: Awaited<ReturnType<typeof callbackWith>>) {
    expect(response.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(/^adg_oidc_return=;.*Path=\/api\/auth\/oidc.*Max-Age=0/),
    );
  }

  it("goes back to the path, query and fragment, sets the session, and clears the cookie", async () => {
    const { callbackUrl, cookies } = await signInReturning(encodeURIComponent(WANTED));
    const response = await callbackWith(callbackUrl, cookies);

    expect(response.headers.get("location")).toBe(`${APP}${WANTED}`);
    expect(decodeSession(response.cookies.get(SESSION_COOKIE)?.value)).toMatchObject({
      status: "active",
      session: { accessToken: ACCESS_TOKEN, mode: "oidc" },
    });
    clearsReturnCookie(response);
  });

  it("goes to the Overview with no return cookie", async () => {
    const { callbackUrl, cookies } = await signInReturning(undefined);
    expectSignedIn(await callbackWith(callbackUrl, cookies));
  });

  it.each([
    ["a full address", encodeURIComponent("https://evil.example/x")],
    ["a protocol-relative address", encodeURIComponent("//evil.example")],
    ["an API path", encodeURIComponent("/api/auth/oidc/start")],
    ["a malformed cookie value", "%E0%A4%A"],
    ["an unencoded raw value", "//evil.example"],
  ])("goes to the Overview, signed in, for %s", async (_name, value) => {
    const { callbackUrl, cookies } = await signInReturning(value);
    const response = await callbackWith(callbackUrl, cookies);

    expectSignedIn(response);
    clearsReturnCookie(response);
  });

  it("a failed sign-in is the failure page, not the wanted page, and still clears the cookie", async () => {
    allowedScopes = ["openid", "profile", "email", "adg.access"];
    const { callbackUrl, cookies } = await signIn("");
    const response = await callbackWith(callbackUrl, { ...cookies, [OIDC_RETURN_COOKIE]: encodeURIComponent(WANTED) });

    expectRefused(response, "invalid_scope");
    clearsReturnCookie(response);
  });

  it("a state mismatch still refuses with a return cookie present, before any token request", async () => {
    const { callbackUrl, cookies } = await signInReturning(encodeURIComponent(WANTED));
    const forged = new URL(callbackUrl);
    forged.searchParams.set("state", "someone-elses-state");

    const response = await callbackWith(forged.href, cookies);

    expectRefused(response, "state_mismatch");
    expect(tokenRequests).toBe(0);
    clearsReturnCookie(response);
  });

  it("keeps the path out of the provider redirect, the start cookies and every log line", async () => {
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.join(" "))),
    );
    allowedScopes = ["openid", "profile", "email", "adg.access"];
    vi.stubEnv("ADG_OIDC_REQUEST_SCOPES", OKTA);

    const started = await start.GET(
      new Request(`${APP}/api/auth/oidc/start`, { headers: { cookie: `${OIDC_RETURN_COOKIE}=${encodeURIComponent(WANTED)}` } }),
    );
    const { callbackUrl, cookies } = await signInReturning(encodeURIComponent(WANTED));
    await callbackWith(callbackUrl, cookies);
    await callbackWith(callbackUrl, { ...cookies, [OIDC_STATE_COOKIE]: "wrong" });
    spies.forEach((spy) => spy.mockRestore());

    expect(started.headers.get("location")).not.toContain("fs01");
    expect(started.headers.get("location")).not.toContain("resources");
    expect(started.headers.getSetCookie().join("\n")).not.toContain(OIDC_RETURN_COOKIE);
    expect(logged.join("\n")).not.toMatch(/fs01|resources|%5C/);
  });
});
