// @vitest-environment jsdom
/**
 * Anonymous read-only demo access, web tier (D-ADG-10B, DESIGN.md section 7).
 *
 * `currentViewer` is the real module here. The API decides who is anonymous; the web tier only
 * asks, with no token, and treats anything but an explicit `source: "anonymous"` answer as the
 * signed-out screen it always showed. Nothing is stored for an anonymous visitor.
 */

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "@/components/AppShell";
import * as adg from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import { encodeSession } from "@/lib/auth/session";
import type { AuthConfig, Principal } from "@/lib/contracts";

const cookieJar = vi.hoisted(() => ({
  value: undefined as string | undefined,
  set: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => (cookieJar.value === undefined ? undefined : { value: cookieJar.value }),
    set: cookieJar.set,
    delete: cookieJar.delete,
  }),
}));
vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
}));
vi.mock("@/lib/api/adg", () => ({
  fetchPrincipal: vi.fn(),
  fetchAuthConfig: vi.fn(),
  fetchRuntime: vi.fn(),
}));

const ANONYMOUS: Principal = {
  subject: "anonymous",
  display_name: "Anonymous visitor",
  email: null,
  source: "anonymous",
  development: false,
  roles: [],
  capabilities: ["changes:read", "collectors:read", "risks:read"],
  inactive_roles: [],
  unrecognized_roles: [],
  expires_at: null,
};

const unauthenticated = {
  ok: false as const,
  failure: { kind: "unauthenticated" as const, status: 401, message: "Sign in." },
};

beforeEach(() => {
  vi.clearAllMocks();
  cookieJar.value = undefined;
});

describe("currentViewer without a session", () => {
  it("is anonymous only when the API says so, asked with no token", async () => {
    vi.mocked(adg.fetchPrincipal).mockResolvedValue({ ok: true, data: ANONYMOUS });
    const viewer = await currentViewer();
    expect(viewer).toEqual({ status: "anonymous", principal: ANONYMOUS });
    expect(adg.fetchPrincipal).toHaveBeenCalledWith(null);
  });

  it("creates and stores nothing for an anonymous visitor", async () => {
    vi.mocked(adg.fetchPrincipal).mockResolvedValue({ ok: true, data: ANONYMOUS });
    await currentViewer();
    expect(cookieJar.set).not.toHaveBeenCalled();
    expect(cookieJar.delete).not.toHaveBeenCalled();
  });

  it("is the signed-out screen when the API refuses (every deployment but the demo)", async () => {
    vi.mocked(adg.fetchPrincipal).mockResolvedValue(unauthenticated);
    expect(await currentViewer()).toEqual({ status: "signed-out", reason: "no-session", markedSignedOut: false });
  });

  it("is the signed-out screen when the API cannot be reached", async () => {
    vi.mocked(adg.fetchPrincipal).mockResolvedValue({
      ok: false,
      failure: { kind: "unreachable", status: null, message: "down" },
    });
    expect(await currentViewer()).toEqual({ status: "signed-out", reason: "no-session", markedSignedOut: false });
  });

  it("does not take any other principal for an anonymous one", async () => {
    vi.mocked(adg.fetchPrincipal).mockResolvedValue({
      ok: true,
      data: { ...ANONYMOUS, source: "development", subject: "dev:viewer" },
    });
    expect(await currentViewer()).toEqual({ status: "signed-out", reason: "no-session", markedSignedOut: false });
  });
});

describe("currentViewer with a session cookie", () => {
  const session = {
    accessToken: "the-token",
    expiresAt: "2099-01-01T00:00:00Z",
    mode: "development" as const,
  };

  it("sends the session's own token and never asks for anonymous", async () => {
    cookieJar.value = encodeSession(session);
    vi.mocked(adg.fetchPrincipal).mockResolvedValue({
      ok: true,
      data: { ...ANONYMOUS, source: "development", subject: "dev:viewer" },
    });
    const viewer = await currentViewer();
    expect(viewer.status).toBe("signed-in");
    expect(adg.fetchPrincipal).toHaveBeenCalledTimes(1);
    expect(adg.fetchPrincipal).toHaveBeenCalledWith("the-token");
  });

  it("a rejected token is signed out, never anonymous", async () => {
    cookieJar.value = encodeSession(session);
    vi.mocked(adg.fetchPrincipal).mockResolvedValue(unauthenticated);
    expect((await currentViewer()).status).toBe("signed-out");
    expect(adg.fetchPrincipal).toHaveBeenCalledTimes(1);
  });

  it("an expired session says so and is not turned into an anonymous view", async () => {
    cookieJar.value = encodeSession({ ...session, expiresAt: "2000-01-01T00:00:00Z" });
    expect(await currentViewer()).toEqual({ status: "signed-out", reason: "expired", markedSignedOut: false });
    expect(adg.fetchPrincipal).not.toHaveBeenCalled();
  });

  it("a malformed cookie is signed out and is not turned into an anonymous view", async () => {
    cookieJar.value = "not-a-session";
    expect((await currentViewer()).status).toBe("signed-out");
    expect(adg.fetchPrincipal).not.toHaveBeenCalled();
  });
});

describe("the shell for an anonymous visitor", () => {
  const development: AuthConfig = {
    mode: "development",
    development: true,
    environment: "development",
    issuer: null,
    client_id: null,
    authorization_endpoint: null,
    token_endpoint: null,
    scopes: [],
    development_accounts: ["viewer"],
    roles: [],
  };

  async function renderShell(config: AuthConfig) {
    vi.mocked(adg.fetchPrincipal).mockResolvedValue({ ok: true, data: ANONYMOUS });
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: config });
    vi.mocked(adg.fetchRuntime).mockResolvedValue({
      ok: false,
      failure: { kind: "unreachable", status: null, message: "down" },
    });
    render(await AppShell({ children: <p>page</p> }));
  }

  it("says who is looking, offers the header's sign-in, and shows no search", async () => {
    await renderShell(development);
    expect(screen.getByText("Anonymous visitor")).toBeInTheDocument();
    expect(screen.getByText("read-only")).toBeInTheDocument();
    // A-6: a visitor is read-only because the server gives viewer level, not because of anything the client chose.
    expect(screen.getByText(/read-only: the server gives visitors viewer level/)).toBeInTheDocument();
    // Anonymous access is off wherever this is not the public demo: a visitor sees the header's sign-in, never a /login link.
    expect(screen.getByText("Not signed in")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
    expect(screen.queryByRole("link", { name: "Sign in" })).not.toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeInTheDocument();
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /sign out/i })).not.toBeInTheDocument();
  });

  it("offers no persona list, but still warns, when the API reports development sign-in without naming the environment", async () => {
    await renderShell({ ...development, environment: "production" });
    expect(screen.queryByLabelText("Demo persona")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Development authentication. This deployment issues its own tokens");
    expect(screen.getByRole("alert")).toHaveTextContent("Environment: production.");
  });

  it("keeps the development-authentication warning verbatim", async () => {
    await renderShell(development);
    const banner = screen.getByRole("alert");
    expect(banner).toHaveTextContent(
      "Development authentication. This deployment issues its own tokens and verifies no " +
        "credential. Anyone who can reach it can sign in as any account. " +
        "Environment: development.",
    );
  });
});
