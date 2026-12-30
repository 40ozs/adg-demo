// @vitest-environment jsdom
/**
 * Automatic entry to a public demo (owner decision 01 §3): signed out, a visitor account named, no sign-out marker.
 * The browser makes the one POST; every failure ends in the button; nothing loops.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import type { JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "@/components/AppShell";
import { COOKIES_MESSAGE, FAILED_MESSAGE, NO_ATTEMPT_KEY, RATE_MESSAGE, resetDemoEntryForTests } from "@/components/DemoEntry";
import { SIGN_IN_TIMEOUT_DETAIL, SIGN_IN_TIMEOUT_MS } from "@/lib/auth/sign-in";
import { SignedOutNoticeView } from "@/components/SignedOutNoticeView";
import * as adg from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import type { AuthConfig } from "@/lib/contracts";

const push = vi.fn();
const replace = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace, refresh }),
  usePathname: () => window.location.pathname,
}));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock("@/lib/api/adg", () => ({
  fetchAuthConfig: vi.fn(),
  fetchRuntime: vi.fn(),
  fetchDemoInfo: vi.fn(() => Promise.resolve({ ok: false, failure: { kind: "unreachable", status: null, message: "" } })),
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));

const fetchSpy = vi.fn((..._args: unknown[]) => Promise.resolve(Response.json({ principal: {} })));
const notice = { kind: "signed-out", expired: false, detail: null } as const;
const SIGNED_IN = {
  status: "signed-in",
  session: { accessToken: "t", expiresAt: "2099-01-01T00:00:00Z", mode: "development" },
  principal: { subject: "dev:viewer", display_name: "Demo Viewer", roles: ["viewer"], capabilities: [] },
} as const;

const config = (over: Partial<AuthConfig> = {}): AuthConfig => ({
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
  visitor_account: "viewer",
  ...over,
});

beforeEach(() => {
  sessionStorage.clear();
  resetDemoEntryForTests();
  for (const mock of [push, replace, refresh, fetchSpy]) mock.mockClear();
  fetchSpy.mockImplementation(() => Promise.resolve(Response.json({ principal: {} })));
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.pushState({}, "", "/");
});

async function shell(path: string, opts: { viewer?: object; config?: AuthConfig; marked?: boolean; page?: JSX.Element } = {}): Promise<JSX.Element> {
  window.history.pushState({}, "", path);
  vi.mocked(currentViewer).mockResolvedValue(
    (opts.viewer ?? { status: "signed-out", reason: "no-session", ...(opts.marked === undefined ? {} : { markedSignedOut: opts.marked }) }) as never,
  );
  vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: opts.config ?? config() });
  vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: false, failure: { kind: "unavailable" } } as never);
  return AppShell({ children: opts.page ?? <SignedOutNoticeView facts={notice} noun="this page" /> }) as Promise<JSX.Element>;
}
async function open(path: string, opts: Parameters<typeof shell>[1] = {}): Promise<void> {
  const tree = await shell(path, opts);
  await act(async () => {
    render(tree);
  });
}
const posts = () => fetchSpy.mock.calls.filter(([url]) => url === "/api/auth/dev-login");
const alertText = () => within(document.querySelector(".card.signed-out") as HTMLElement).getAllByRole("alert").map((a) => a.textContent).join(" | ");

describe("automatic entry", () => {
  it.each([
    "/risks/finding/abc",
    "/risks?finding=abc",
    "/risks?severity=critical",
    "/risks#severity=critical",
    "/identities/users#q=alice",
    "/",
  ])("signs in once by POST on %s and refreshes that same page in place", async (path) => {
    await open(path);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(posts()).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledWith("/api/auth/dev-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "viewer" }),
      signal: expect.any(AbortSignal),
    });
    // No navigation at all: the address, its query and its # filter are untouched (the hash-double defect).
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(path);
  });

  it.each(["/login", "/api/adg/auth/me", "/health/ready", "/risks/%252e%252e/x", "/risks/%2f%2fevil.example"])(
    "a current address that is not a plain ADG page lands on the Overview: %s",
    async (path) => {
      await open(path);
      await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
      expect(posts()).toHaveLength(1);
      expect(push).not.toHaveBeenCalled();
    },
  );

  it("the first render is the loading state, from the server: no signed-out wording, no button", async () => {
    const html = renderToString(await shell("/risks"));
    expect(html).toContain("Opening the demo…");
    expect(html).toContain("This is a read-only demo of synthetic data.");
    expect(html).not.toMatch(/Sign in to view|Not signed in|Explore the demo</);
    expect(html).toMatch(/aria-live|role="status"/);
  });

  it("an expired session is not a sign-out: it opens by itself too", async () => {
    await open("/risks", { viewer: { status: "signed-out", reason: "expired" } });
    await waitFor(() => expect(posts()).toHaveLength(1));
  });

  it("does not sign in again after Sign out (the marker): the button shows, no POST", async () => {
    await open("/risks", { marked: true });
    expect(posts()).toHaveLength(0);
    expect(screen.getAllByRole("button", { name: "Explore the demo" })).toHaveLength(2);
    expect(document.body.textContent).not.toContain("Opening the demo");
  });

  it.each([
    ["enterprise mode", config({ mode: "oidc", development: false, development_accounts: [], issuer: "https://idp.example", client_id: "adg" })],
    ["closed mode (development reported, not named development)", config({ environment: "production" })],
    ["no visitor account", config({ visitor_account: null })],
  ])("makes no attempt in %s", async (_name, cfg) => {
    await open("/risks", { config: cfg });
    expect(posts()).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/Opening the demo|Explore the demo/);
  });

  it("a signed-in shell (valid session, a returning visitor or a second tab) makes no attempt", async () => {
    await open("/risks", { viewer: SIGNED_IN, page: <p>the page</p> });
    expect(posts()).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/Opening the demo|Explore the demo/);
  });
});

describe("the 90 s sign-in limit (owner decision 05)", () => {
  const neverAnswers = (...args: unknown[]): Promise<never> =>
    new Promise((_, reject) => (args[1] as RequestInit | undefined)?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  afterEach(() => vi.useRealTimers());

  it("a sign-in with no answer: Opening until 90 s, then the message and the button, no retry; the button then works", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fetchSpy.mockImplementationOnce(neverAnswers);
    await open("/risks#severity=critical");
    await act(async () => vi.advanceTimersByTimeAsync(SIGN_IN_TIMEOUT_MS - 1_000));
    expect(screen.getAllByText("Opening the demo…").length).toBeGreaterThan(0);
    expect(posts()).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(alertText()).toContain(FAILED_MESSAGE);
    expect(screen.getByText(SIGN_IN_TIMEOUT_DETAIL)).toBeInTheDocument();
    expect(screen.queryByText("Opening the demo…")).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(posts()).toHaveLength(1);
    expect(refresh).not.toHaveBeenCalled();
    // Pressing the button signs in, even if the first request had in fact succeeded late on the server.
    vi.useRealTimers();
    const button = screen.getAllByRole("button", { name: "Explore the demo" })[0] as HTMLElement;
    await act(async () => fireEvent.click(button));
    expect(posts()).toHaveLength(2);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(window.location.hash).toBe("#severity=critical");
  });
});

describe("one attempt, never a loop", () => {
  const settle = () => waitFor(() => expect(screen.queryByText("Opening the demo…")).toBeNull());

  it("a 500: the button and the plain message, the API's sentence muted, one POST", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(Response.json({ detail: "The database is busy." }, { status: 500 })));
    await open("/risks");
    await settle();
    expect(alertText()).toContain(FAILED_MESSAGE);
    expect(screen.getByText("The database is busy.")).toHaveClass("muted");
    expect(screen.getAllByRole("button", { name: "Explore the demo" }).length).toBeGreaterThan(0);
    expect(posts()).toHaveLength(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("a 500 whose detail is not a sentence shows no second line", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(new Response("<html>bad gateway</html>", { status: 502 })));
    await open("/risks");
    await settle();
    expect(alertText()).toBe(FAILED_MESSAGE);
    expect(document.querySelector(".card.signed-out .muted:not(:last-child)")).toBeNull();
  });

  it("a 429: the exact rate message, whatever the API said", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(Response.json({ detail: "Some other backend wording." }, { status: 429 })));
    await open("/risks");
    await settle();
    expect(RATE_MESSAGE).toBe("Too many sign-ins from your network in the last minute. Wait a minute, then choose Explore the demo.");
    expect(alertText()).toBe(RATE_MESSAGE);
    expect(document.body.textContent).not.toContain("Some other backend wording.");
    expect(posts()).toHaveLength(1);
  });

  it("a thrown fetch", async () => {
    fetchSpy.mockImplementation(() => Promise.reject(new TypeError("Failed to fetch")));
    await open("/risks");
    await settle();
    expect(alertText()).toBe(FAILED_MESSAGE);
    expect(posts()).toHaveLength(1);
  });

  it("200 but the server still sees nobody (cookies blocked): says so, never signs in again by itself", async () => {
    await open("/risks");
    await waitFor(() => expect(alertText()).toContain(COOKIES_MESSAGE));
    expect(posts()).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Explore the demo" }).length).toBeGreaterThan(0);
  });

  it("a full reload after a failure does not try again (the tab remembers a code, nothing else)", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(Response.json({}, { status: 429 })));
    await open("/risks");
    await settle();
    expect(sessionStorage.getItem(NO_ATTEMPT_KEY)).toBe("rate");
    document.body.innerHTML = "";
    resetDemoEntryForTests(); // a reload resets the module; the tab's storage stays
    fetchSpy.mockClear();
    await open("/risks");
    await settle();
    expect(posts()).toHaveLength(0);
    expect(alertText()).toBe(FAILED_MESSAGE); // review L-3: no stale "last minute" after a reload
  });

  it("a provider that remounts while the attempt is still running hears its failure (review L-1, 6a12518)", async () => {
    let answer: (response: Response) => void = () => undefined;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
    await open("/risks");
    expect(posts()).toHaveLength(1);
    cleanup(); // the provider unmounts mid-attempt (for example, /auth/config failed on a navigation)
    await open("/risks/finding/abc"); // and a later navigation mounts it again, same page load
    expect(screen.getAllByText("Opening the demo…").length).toBeGreaterThan(0);
    await act(async () => answer(Response.json({}, { status: 500 })));
    await settle();
    expect(alertText()).toContain(FAILED_MESSAGE);
    expect(screen.getAllByRole("button", { name: "Explore the demo" }).length).toBeGreaterThan(0);
    expect(posts()).toHaveLength(1);
  });

  it("a provider that remounts after a failure shows the failure, not \"Opening the demo…\" (review L-2)", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(Response.json({}, { status: 500 })));
    await open("/risks");
    await settle();
    expect(alertText()).toContain(FAILED_MESSAGE);
    cleanup(); // same page load: the module keeps its state
    fetchSpy.mockClear();
    await open("/risks/finding/abc");
    await settle();
    expect(posts()).toHaveLength(0);
    expect(alertText()).toContain(FAILED_MESSAGE);
  });

  it("a successful button click after a failure clears the message and refreshes", async () => {
    fetchSpy.mockImplementationOnce(() => Promise.resolve(Response.json({}, { status: 500 })));
    await open("/risks");
    await settle();
    expect(alertText()).toContain(FAILED_MESSAGE);
    const button = screen.getAllByRole("button", { name: "Explore the demo" })[0] as HTMLElement;
    await act(async () => fireEvent.click(button));
    expect(posts()).toHaveLength(2);
    expect(refresh).toHaveBeenCalled();
  });

  it("a double click sends one POST", async () => {
    await open("/risks", { marked: true });
    const button = screen.getAllByRole("button", { name: "Explore the demo" })[0] as HTMLElement;
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(posts()).toHaveLength(1);
  });

  it("200 from a button click while the server still sees nobody says so, and does not move focus", async () => {
    await open("/risks", { marked: true });
    const button = screen.getAllByRole("button", { name: "Explore the demo" })[0] as HTMLElement;
    await act(async () => fireEvent.click(button));
    await waitFor(() => expect(alertText()).toContain(COOKIES_MESSAGE));
    expect(posts()).toHaveLength(1);
  });

  it("after a button sign-in, focus moves to the main region once the server renders the visitor signed in", async () => {
    const signedOutTree = await shell("/risks", { marked: true });
    const view = render(signedOutTree);
    const signedInTree = await shell("/risks", { viewer: SIGNED_IN, page: <p>the page</p> });
    // The refresh re-renders the shell from the server: here, as the signed-in shell, in the same place in the tree.
    refresh.mockImplementation(() => view.rerender(signedInTree));
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Explore the demo" })[0] as HTMLElement));
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById("main")));
    expect(posts()).toHaveLength(1);
    expect(document.body.textContent).not.toContain(COOKIES_MESSAGE);
  });
});

describe("the header on the landing", () => {
  it("shows one Explore the demo on the Overview landing, not two", async () => {
    const { default: Overview } = await import("@/app/page");
    vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out", reason: "no-session", markedSignedOut: true } as never);
    vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: config() });
    vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: false, failure: { kind: "unavailable" } } as never);
    window.history.pushState({}, "", "/");
    const landing = await Overview({ searchParams: Promise.resolve({}) });
    render(await AppShell({ children: landing }));
    expect(screen.getAllByRole("button", { name: "Explore the demo" })).toHaveLength(1);
  });
});
