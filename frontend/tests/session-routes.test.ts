/**
 * B12: the web tier's sign-in, sign-out and write handlers.
 *
 * - every handler that signs in, signs out or writes refuses a cross-site request (T10);
 * - signing out revokes a development token on the API and clears the cookie even when the
 *   API call fails; switching accounts revokes the token being replaced (T6, E24).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/current", () => ({ currentSession: vi.fn() }));
vi.mock("@/lib/api/adg", () => ({
  developmentLogin: vi.fn(),
  developmentLogout: vi.fn(),
  storeSimulation: vi.fn(),
  previewSimulation: vi.fn(),
  deleteSimulation: vi.fn(),
  evaluateSimulation: vi.fn(),
  createWatch: vi.fn(),
  updateWatch: vi.fn(),
  deleteWatch: vi.fn(),
  fetchAuthConfig: vi.fn(),
}));

import * as adg from "@/lib/api/adg";
import { currentSession } from "@/lib/auth/current";
import { isSameOrigin } from "@/lib/auth/origin";
import { SESSION_COOKIE, SIGNED_OUT_COOKIE } from "@/lib/auth/session";
import type { AuthConfig, EbmError } from "@/lib/contracts";
import * as devLogin from "@/app/api/auth/dev-login/route";
import * as logout from "@/app/api/auth/logout/route";
import * as oidcCallback from "@/app/api/auth/oidc/callback/route";
import * as oidcStart from "@/app/api/auth/oidc/start/route";
import * as simulations from "@/app/api/simulations/route";
import * as preview from "@/app/api/simulations/preview/route";
import * as simulation from "@/app/api/simulations/[simulationId]/route";
import * as evaluations from "@/app/api/simulations/[simulationId]/evaluations/route";
import * as watches from "@/app/api/watches/route";
import * as watch from "@/app/api/watches/[watchId]/route";

const APP = "http://localhost:3000";

function authConfig(environment: string): AuthConfig {
  return {
    mode: "development",
    development: true,
    environment,
    issuer: null,
    client_id: null,
    authorization_endpoint: null,
    token_endpoint: null,
    scopes: [],
    development_accounts: ["viewer"],
    roles: [],
  };
}
const SESSION = { accessToken: "old-token", expiresAt: "2099-01-01T00:00:00Z", mode: "development" as const };
const params = { params: Promise.resolve({ simulationId: "s1", watchId: "w1" }) };

type Handler = (request: Request, context: typeof params) => Promise<Response>;

const HANDLERS: [string, string, Handler][] = [
  ["POST", "/api/auth/dev-login", devLogin.POST as Handler],
  ["POST", "/api/auth/logout", logout.POST as Handler],
  ["POST", "/api/simulations", simulations.POST as Handler],
  ["POST", "/api/simulations/preview", preview.POST as Handler],
  ["DELETE", "/api/simulations/s1", simulation.DELETE as Handler],
  ["POST", "/api/simulations/s1/evaluations", evaluations.POST as Handler],
  ["POST", "/api/watches", watches.POST as Handler],
  ["PATCH", "/api/watches/w1", watch.PATCH as Handler],
  ["DELETE", "/api/watches/w1", watch.DELETE as Handler],
];

function request(method: string, path: string, headers: Record<string, string> = {}): Request {
  return new Request(`${APP}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: method === "DELETE" ? undefined : JSON.stringify({ username: "viewer" }),
  });
}

beforeEach(() => {
  vi.stubEnv("ADG_WEB_URL", "");
  vi.mocked(currentSession).mockResolvedValue(null);
  vi.mocked(adg.developmentLogout).mockResolvedValue({ ok: true, data: { signed_out: true } });
  vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: authConfig("development") });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("isSameOrigin", () => {
  it("passes a request carrying neither header: no browser form sent it", () => {
    expect(isSameOrigin(new Request(`${APP}/x`, { method: "POST" }))).toBe(true);
  });

  it("passes this app's own origin and a same-origin or user-initiated fetch", () => {
    for (const site of ["same-origin", "none"]) {
      const same = new Request(`${APP}/x`, {
        method: "POST",
        headers: { origin: APP, "sec-fetch-site": site },
      });
      expect(isSameOrigin(same)).toBe(true);
    }
  });

  it("refuses another origin, and a same-site or cross-site fetch", () => {
    const foreign = new Request(`${APP}/x`, { method: "POST", headers: { origin: "https://evil.example" } });
    expect(isSameOrigin(foreign)).toBe(false);
    for (const site of ["cross-site", "same-site"]) {
      const fetched = new Request(`${APP}/x`, { method: "POST", headers: { "sec-fetch-site": site } });
      expect(isSameOrigin(fetched)).toBe(false);
    }
  });

  it("compares with the configured ADG_WEB_URL, not the request's own host", () => {
    vi.stubEnv("ADG_WEB_URL", "https://adg.example/");
    const atConfigured = new Request(`${APP}/x`, {
      method: "POST",
      headers: { origin: "https://adg.example" },
    });
    const atRequestHost = new Request(`${APP}/x`, { method: "POST", headers: { origin: APP } });
    expect(isSameOrigin(atConfigured)).toBe(true);
    expect(isSameOrigin(atRequestHost)).toBe(false);
  });
});

describe.each(HANDLERS)("%s %s", (method, path, handler) => {
  it("answers 403 to a cross-site Origin and does nothing else", async () => {
    const response = await handler(request(method, path, { origin: "https://evil.example" }), params);

    expect(response.status).toBe(403);
    expect(currentSession).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("answers 403 to Sec-Fetch-Site: cross-site", async () => {
    const response = await handler(request(method, path, { "sec-fetch-site": "cross-site" }), params);

    expect(response.status).toBe(403);
  });

  it("passes a same-origin request through", async () => {
    vi.mocked(adg.developmentLogin).mockResolvedValue({
      ok: false,
      failure: { kind: "not_found", status: 404, message: "no such account" },
    });

    const response = await handler(
      request(method, path, { origin: APP, "sec-fetch-site": "same-origin" }),
      params,
    );

    expect(response.status).not.toBe(403);
  });
});

describe.each(HANDLERS)("%s %s answers with the envelope (B17, C5/C6)", (method, path, handler) => {
  it("refuses a cross-site request with an envelope and a valid id", async () => {
    const response = await handler(request(method, path, { origin: "https://evil.example" }), params);
    const body = (await response.json()) as EbmError;

    expect(body.error.code).toBe("forbidden");
    expect(body.detail).toMatch(/did not come from this application/);
    expect(response.headers.get("X-Request-ID")).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(body.error.request_id).toBe(response.headers.get("X-Request-ID"));
  });

  it("adopts a valid inbound request id for its own refusal", async () => {
    const response = await handler(
      request(method, path, { origin: "https://evil.example", "X-Request-ID": "caller-1" }),
      params,
    );
    expect(response.headers.get("X-Request-ID")).toBe("caller-1");
  });
});

describe("a relayed API failure (B17)", () => {
  const envelope =
    '{"detail":"No such simulation.","error":{"code":"not_found",' +
    '"message":"The requested resource was not found.","request_id":"api-7"}}';

  it("passes the API's envelope through with its status and id", async () => {
    vi.mocked(currentSession).mockResolvedValue(SESSION);
    vi.mocked(adg.deleteSimulation).mockResolvedValue({
      ok: false,
      failure: {
        kind: "not_found",
        status: 404,
        message: "m",
        code: "not_found",
        requestId: "api-7",
        envelope,
      },
    });

    const response = await simulation.DELETE(request("DELETE", "/api/simulations/s1"), params);

    expect(response.status).toBe(404);
    expect(response.headers.get("X-Request-ID")).toBe("api-7");
    expect(await response.text()).toBe(envelope);
  });

  it("refuses a missing session and a bad body with the envelope", async () => {
    const unauthenticated = await simulations.POST(request("POST", "/api/simulations"));
    expect(((await unauthenticated.json()) as EbmError).error.code).toBe("unauthenticated");

    const empty = new Request(`${APP}/api/auth/dev-login`, { method: "POST", body: "{}" });
    const refused = await devLogin.POST(empty);
    const body = (await refused.json()) as EbmError;
    expect(refused.status).toBe(400);
    expect(body).toMatchObject({
      detail: "Choose an account to sign in as.",
      error: { code: "validation_failed" },
    });
  });

  it("answers 504 when the API outlived the deadline", async () => {
    vi.mocked(currentSession).mockResolvedValue(SESSION);
    vi.mocked(adg.deleteSimulation).mockResolvedValue({
      ok: false,
      failure: { kind: "timeout", status: null, message: "did not answer within 10 seconds" },
    });

    const response = await simulation.DELETE(request("DELETE", "/api/simulations/s1"), params);

    expect(response.status).toBe(504);
    expect(((await response.json()) as EbmError).error.code).toBe("upstream_timeout");
  });
});

describe("development sign-in only where the deployment names itself development", () => {
  it.each(["production", "test", "", "staging"])("refuses before calling the API when the environment is %j", async (environment) => {
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: authConfig(environment) });

    const response = await devLogin.POST(request("POST", "/api/auth/dev-login", { origin: APP }));

    expect(response.status).toBe(403);
    expect(((await response.json()) as EbmError).error.code).toBe("forbidden");
    expect(adg.developmentLogin).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("relays a failure to read the configuration, and still does not sign in", async () => {
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: false, failure: { kind: "unreachable", status: null, message: "m" } });

    const response = await devLogin.POST(request("POST", "/api/auth/dev-login", { origin: APP }));

    expect(response.status).toBe(502);
    expect(adg.developmentLogin).not.toHaveBeenCalled();
  });
});

describe("signing out", () => {
  it("revokes the development token on the API, then clears the cookie", async () => {
    vi.mocked(currentSession).mockResolvedValue(SESSION);

    const response = await logout.POST(request("POST", "/api/auth/logout", { origin: APP }));

    expect(adg.developmentLogout).toHaveBeenCalledWith("old-token", { "X-Request-ID": expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/) });
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toMatch(new RegExp(`^${SESSION_COOKIE}=;.*Max-Age=0`));
  });

  it("clears the cookie even when the API call fails", async () => {
    vi.mocked(currentSession).mockResolvedValue(SESSION);
    vi.mocked(adg.developmentLogout).mockResolvedValue({
      ok: false,
      failure: { kind: "unreachable", status: null, message: "down" },
    });

    const response = await logout.POST(request("POST", "/api/auth/logout", { origin: APP }));

    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toMatch(/Max-Age=0/);
  });

  it("does not call the API for an OIDC session, which ADG cannot revoke", async () => {
    vi.mocked(currentSession).mockResolvedValue({ ...SESSION, mode: "oidc" });

    await logout.POST(request("POST", "/api/auth/logout", { origin: APP }));

    expect(adg.developmentLogout).not.toHaveBeenCalled();
  });
});

describe("switching accounts", () => {
  it("revokes the token of the cookie it replaces", async () => {
    vi.mocked(currentSession).mockResolvedValue(SESSION);
    vi.mocked(adg.developmentLogin).mockResolvedValue({
      ok: true,
      data: {
        access_token: "new-token",
        token_type: "Bearer",
        expires_at: "2099-01-01T00:00:00Z",
        principal: { subject: "dev:viewer" },
        warning: "",
      } as never,
    });

    const response = await devLogin.POST(request("POST", "/api/auth/dev-login", { origin: APP }));

    expect(response.status).toBe(200);
    expect(adg.developmentLogout).toHaveBeenCalledWith("old-token", { "X-Request-ID": expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/) });
    expect(response.headers.get("set-cookie")).toContain(`${SESSION_COOKIE}=`);
  });

  it("keeps the current session when the new sign-in fails", async () => {
    vi.mocked(currentSession).mockResolvedValue(SESSION);
    vi.mocked(adg.developmentLogin).mockResolvedValue({
      ok: false,
      failure: { kind: "not_found", status: 404, message: "no such account" },
    });

    const response = await devLogin.POST(request("POST", "/api/auth/dev-login", { origin: APP }));

    expect(response.status).toBe(404);
    expect(adg.developmentLogout).not.toHaveBeenCalled();
  });
});

describe("the demo sign-in limit", () => {
  it("relays the API's 429 with Retry-After and sets no session cookie", async () => {
    vi.mocked(adg.developmentLogin).mockResolvedValue({
      ok: false,
      failure: { kind: "invalid_request", status: 429, message: "m", detail: "Too many sign-ins.", retryAfter: "3" },
    });

    const response = await devLogin.POST(request("POST", "/api/auth/dev-login", { origin: APP }));

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("3");
    expect(response.headers.get("set-cookie") ?? "").not.toContain(`${SESSION_COOKIE}=`);
  });
});

describe("the edge's client identity (B12F)", () => {
  const signedIn = {
    ok: true,
    data: {
      access_token: "new-token",
      token_type: "Bearer",
      expires_at: "2099-01-01T00:00:00Z",
      principal: { subject: "dev:viewer" },
      warning: "",
    },
  } as never;

  it("is passed on to the API's sign-in", async () => {
    vi.mocked(adg.developmentLogin).mockResolvedValue(signedIn);

    await devLogin.POST(
      request("POST", "/api/auth/dev-login", {
        origin: APP,
        "x-adg-client-ip": "203.0.113.7",
        "x-adg-edge-secret": "e".repeat(40),
      }),
    );

    expect(adg.developmentLogin).toHaveBeenCalledWith("viewer", {
      "x-adg-client-ip": "203.0.113.7",
      "x-adg-edge-secret": "e".repeat(40),
      "X-Request-ID": expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/),
    });
  });

  it("is omitted when absent", async () => {
    vi.mocked(adg.developmentLogin).mockResolvedValue(signedIn);

    await devLogin.POST(request("POST", "/api/auth/dev-login", { origin: APP }));

    expect(adg.developmentLogin).toHaveBeenCalledWith("viewer", { "X-Request-ID": expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/) });
  });
});

describe("the request id on a write relay (review n4)", () => {
  const WRITES: [string, string, Handler, keyof typeof adg][] = [
    ["POST", "/api/simulations", simulations.POST as Handler, "storeSimulation"],
    ["POST", "/api/simulations/preview", preview.POST as Handler, "previewSimulation"],
    ["DELETE", "/api/simulations/s1", simulation.DELETE as Handler, "deleteSimulation"],
    ["POST", "/api/simulations/s1/evaluations", evaluations.POST as Handler, "evaluateSimulation"],
    ["POST", "/api/watches", watches.POST as Handler, "createWatch"],
    ["PATCH", "/api/watches/w1", watch.PATCH as Handler, "updateWatch"],
    ["DELETE", "/api/watches/w1", watch.DELETE as Handler, "deleteWatch"],
  ];
  const BODY = JSON.stringify({
    changes: [{}],
    name: "n",
    kind: "share",
    key: "k",
    label: "l",
    triggers: ["t"],
  });

  it.each(WRITES)("%s %s forwards the caller's valid id upstream", async (method, path, handler, name) => {
    vi.mocked(currentSession).mockResolvedValue(SESSION);
    const call = vi.mocked(adg[name] as (...args: unknown[]) => unknown);
    call.mockResolvedValue({ ok: true, data: {} });

    await handler(
      new Request(`${APP}${path}`, {
        method,
        headers: { "content-type": "application/json", origin: APP, "X-Request-ID": "caller-9" },
        body: method === "DELETE" ? undefined : BODY,
      }),
      params,
    );

    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0].at(-1)).toEqual({ "X-Request-ID": "caller-9" });
  });

  it("answers a sign-in under its own id when the API's id breaks C6 (review n3)", async () => {
    vi.mocked(adg.developmentLogin).mockResolvedValue({
      ok: true,
      requestId: "not valid id",
      data: {
        access_token: "new-token",
        token_type: "Bearer",
        expires_at: "2099-01-01T00:00:00Z",
        principal: { subject: "dev:viewer" },
        warning: "",
      },
    } as never);
    const response = await devLogin.POST(
      request("POST", "/api/auth/dev-login", { origin: APP, "X-Request-ID": "caller-3" }),
    );
    expect(response.headers.get("X-Request-ID")).toBe("caller-3");
  });

  it("sends a minted id, never an invalid inbound one, on sign-in", async () => {
    vi.mocked(adg.developmentLogin).mockResolvedValue({
      ok: false,
      failure: { kind: "not_found", status: 404, message: "no such account" },
    });
    await devLogin.POST(request("POST", "/api/auth/dev-login", { origin: APP, "X-Request-ID": "x".repeat(65) }));
    const sent = vi.mocked(adg.developmentLogin).mock.calls[0][1] as Record<string, string>;
    expect(sent["X-Request-ID"]).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(sent["X-Request-ID"]).not.toBe("x".repeat(65));
  });
});

describe("beginning an OIDC sign-in (review n4)", () => {
  it.each([
    ["timeout", 504, "upstream_timeout"],
    ["unreachable", 502, "upstream_unreachable"],
  ] as const)("answers a %s reading the configuration with %i %s", async (kind, status, code) => {
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({
      ok: false,
      failure: { kind, status: null, message: "m" },
    });

    const response = await oidcStart.GET(new Request(`${APP}/api/auth/oidc/start`));

    expect(response.status).toBe(status);
    expect(((await response.json()) as EbmError).error.code).toBe(code);
  });
});

describe("the request id on the OIDC redirects (B19, D-29)", () => {
  const ID = /^[A-Za-z0-9_-]{1,64}$/;
  const OIDC_CONFIG = {
    ok: true,
    data: {
      mode: "oidc",
      issuer: "https://idp.example.com",
      client_id: "adg-web",
      authorization_endpoint: "https://idp.example.com/authorize",
      token_endpoint: "https://idp.example.com/token",
      scopes: ["openid"],
    },
  } as never;
  const HANDSHAKE = "adg_oidc_state=s1; adg_oidc_verifier=v1";

  function get(path: string, headers: Record<string, string> = {}): Request {
    return new Request(`${APP}${path}`, { headers });
  }

  type Case = [string, () => Request, () => void];
  const REDIRECTS: Case[] = [
    ["start", () => get("/api/auth/oidc/start"), () => {}],
    ["callback, provider error", () => get("/api/auth/oidc/callback?error=access_denied"), () => {}],
    ["callback, no code", () => get("/api/auth/oidc/callback"), () => {}],
    ["callback, state mismatch", () => get("/api/auth/oidc/callback?code=c&state=other"), () => {}],
    [
      "callback, signed in",
      () => get("/api/auth/oidc/callback?code=c&state=s1", { cookie: HANDSHAKE }),
      () => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => Response.json({ access_token: "t", expires_in: 3600 })),
        );
      },
    ],
  ];

  function handler(name: string): (request: Request) => Promise<Response> {
    return name === "start" ? oidcStart.GET : oidcCallback.GET;
  }

  // RETRO-ADG-b520ff9-1: both handshake cookies, the PKCE verifier included, end on every path.
  function expectHandshakeCleared(response: Response): void {
    const cookies = response.headers.getSetCookie();
    for (const name of ["adg_oidc_state", "adg_oidc_verifier"]) {
      expect(cookies).toContainEqual(expect.stringMatching(new RegExp(`^${name}=;.*Max-Age=0`)));
    }
  }

  beforeEach(() => {
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue(OIDC_CONFIG);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(REDIRECTS)("%s forwards the caller's valid id", async (name, make, arrange) => {
    arrange();
    const incoming = make();
    incoming.headers.set("X-Request-ID", "caller-7");

    const response = await handler(name)(incoming);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBeTruthy();
    expect(response.headers.get("X-Request-ID")).toBe("caller-7");
  });

  it.each(REDIRECTS)("%s mints an id for a missing or invalid one", async (name, make, arrange) => {
    arrange();
    for (const value of [null, "not valid id", "a.b", "café"]) {
      const incoming = make();
      if (value !== null) {
        incoming.headers.set("X-Request-ID", value);
      }
      const response = await handler(name)(incoming);
      const id = response.headers.get("X-Request-ID");
      expect(response.status).toBe(307);
      expect(id).toMatch(ID);
      expect(id).not.toBe(value);
    }
  });

  // B19-R F1: a throw inside the callback is the failure redirect with an id, not a bare 500.
  it.each([
    ["a malformed handshake cookie", () => get("/api/auth/oidc/callback?code=c&state=s1", { cookie: "adg_oidc_state=%E0%A4%A" }), () => {}],
    [
      "a token endpoint answering 200 with a non-JSON body",
      () => get("/api/auth/oidc/callback?code=c&state=s1", { cookie: HANDSHAKE }),
      () => vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>not json</html>", { status: 200 }))),
    ],
  ] as Case[])("%s redirects to the sign-in failure with a valid id", async (_name, make, arrange) => {
    arrange();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const value of [null, "caller-8"]) {
      const incoming = make();
      if (value !== null) {
        incoming.headers.set("X-Request-ID", value);
      }

      const response = await oidcCallback.GET(incoming);
      const id = response.headers.get("X-Request-ID");
      const location = new URL(response.headers.get("location") ?? "");

      expect(response.status).toBe(307);
      expect(location.pathname).toBe("/login");
      expect(location.searchParams.get("error")).toBe("internal_error");
      expect(id).toMatch(ID);
      if (value !== null) {
        expect(id).toBe(value);
      }
      expect(response.headers.get("set-cookie")).toContain("adg_oidc_state=;");
      expectHandshakeCleared(response);
      // Class only: never the message, which may quote the code or the cookie.
      const logged = errors.mock.calls.at(-1)?.[0] as string;
      expect(JSON.parse(logged)).toEqual({
        event: "adg.oidc.callback_failed",
        error_class: expect.stringMatching(/^(URIError|SyntaxError)$/),
        request_id: id,
      });
      expect(logged).not.toContain("%E0");
      expect(logged).not.toContain("not json");
    }
    errors.mockRestore();
  });

  it("signs in on the success path, so that case is the redirect it claims to be", async () => {
    REDIRECTS[4][2]();
    const response = await oidcCallback.GET(REDIRECTS[4][1]());
    expect(response.headers.get("location")).toBe(`${APP}/`);
    expect(response.headers.get("set-cookie")).toContain(SESSION_COOKIE);
    expectHandshakeCleared(response);
  });
});

describe("the sign-out marker (a public demo does not sign a visitor straight back in)", () => {
  const cookieOf = (response: Response, name: string) => response.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  const login = () =>
    vi.mocked(adg.developmentLogin).mockResolvedValue({
      ok: true,
      data: { access_token: "t", token_type: "Bearer", expires_at: "2099-01-01T00:00:00Z", principal: { subject: "dev:viewer" }, warning: "" } as never,
    });

  it("logout sets adg_signed_out=1: httpOnly, SameSite=Lax, Path=/, a session cookie, not Secure over http", async () => {
    const response = await logout.POST(request("POST", "/api/auth/logout", { origin: APP }));
    const marker = cookieOf(response, SIGNED_OUT_COOKIE) ?? "";
    expect(marker).toMatch(/^adg_signed_out=1;/);
    expect(marker).toMatch(/HttpOnly/i);
    expect(marker).toMatch(/SameSite=lax/i);
    expect(marker).toMatch(/Path=\//);
    expect(marker).not.toMatch(/Max-Age|Expires/i);
    expect(marker).not.toMatch(/Secure/i);
  });

  it("is Secure exactly when the session cookie is", async () => {
    vi.stubEnv("ADG_WEB_URL", "https://adg.example");
    const response = await logout.POST(request("POST", "/api/auth/logout", { origin: "https://adg.example" }));
    expect(cookieOf(response, SIGNED_OUT_COOKIE)).toMatch(/Secure/i);
    expect(cookieOf(response, SESSION_COOKIE)).toMatch(/Secure/i);
  });

  it("logout sets it even when the API call fails", async () => {
    vi.mocked(currentSession).mockResolvedValue(SESSION);
    vi.mocked(adg.developmentLogout).mockResolvedValue({ ok: false, failure: { kind: "unreachable", status: null, message: "down" } });
    const response = await logout.POST(request("POST", "/api/auth/logout", { origin: APP }));
    expect(cookieOf(response, SIGNED_OUT_COOKIE)).toMatch(/^adg_signed_out=1;/);
  });

  it("a successful dev-login clears it", async () => {
    login();
    const response = await devLogin.POST(request("POST", "/api/auth/dev-login", { origin: APP }));
    expect(response.status).toBe(200);
    expect(cookieOf(response, SIGNED_OUT_COOKIE)).toMatch(/^adg_signed_out=;.*Max-Age=0/);
  });

  it("a refused dev-login does not touch it", async () => {
    vi.mocked(adg.developmentLogin).mockResolvedValue({ ok: false, failure: { kind: "invalid_request", status: 429, message: "slow down", detail: "Too many." } });
    const response = await devLogin.POST(request("POST", "/api/auth/dev-login", { origin: APP }));
    expect(response.status).toBe(429);
    expect(cookieOf(response, SIGNED_OUT_COOKIE)).toBeUndefined();
  });
});
