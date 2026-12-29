// @vitest-environment jsdom
/**
 * ADG's wiring of enterprise-ui's theme system (EFM-FINAL-SPRINT-01 P06).
 *
 * Two things are ADG's responsibility, not enterprise-ui's (which has its own unit tests for
 * the resolution logic itself): the root layout embeds the pre-hydration no-flash script
 * verbatim, and the toggle mounted inside the real shell actually persists a choice, survives
 * a fresh mount (reload / new tab both just read the same localStorage key on mount), and
 * follows a live OS theme change while set to "system".
 */

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEY, THEME_ATTRIBUTE, buildNoFlashScript } from "enterprise-ui";

import RootLayout from "@/app/layout";
import { AppShell } from "@/components/AppShell";
import * as adg from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import type { AuthConfig, RuntimeInfo } from "@/lib/contracts";

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    prefetch,
    ...rest
  }: {
    children: React.ReactNode;
    href: string;
    prefetch?: boolean;
  }) => (
    <a href={href} data-prefetch={prefetch === false ? "off" : undefined} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
}));
vi.mock("@/lib/auth/current", () => ({ currentViewer: vi.fn() }));
vi.mock("@/lib/api/adg", () => ({
  fetchAuthConfig: vi.fn(),
  fetchRuntime: vi.fn(),
  fetchDemoInfo: vi.fn(() => Promise.resolve({ ok: false, failure: { kind: "unreachable", status: null, message: "" } })),
}));

const production: RuntimeInfo = {
  runtime_mode: "production",
  data_source: "collectors",
  synthetic: false,
  dataset: null,
  notice: null,
};

const oidc: AuthConfig = {
  mode: "oidc",
  development: false,
  environment: "production",
  issuer: "https://login.example.test/v2.0",
  client_id: "adg",
  authorization_endpoint: null,
  token_endpoint: null,
  scopes: [],
  development_accounts: [],
  roles: [],
};

/** This jsdom setup has no built-in Storage; a tiny in-memory one is enough for persistence
 * checks (same approach as tests/recent.test.ts for lib/recent's own localStorage usage). */
class MemoryStorage implements Storage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  clear() {
    this.items.clear();
  }
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  setItem(key: string, value: string) {
    this.items.set(key, String(value));
  }
}

/** A matchMedia stub whose "prefers-color-scheme: dark" answer can change live, and that
 * remembers listeners across repeated `window.matchMedia(query)` calls (enterprise-ui's
 * ThemeProvider re-queries rather than caching the MediaQueryList). */
function stubMatchMedia(initialDark: boolean) {
  let dark = initialDark;
  const listeners = new Map<string, Set<() => void>>();
  window.matchMedia = vi.fn().mockImplementation((query: string) => {
    if (!listeners.has(query)) listeners.set(query, new Set());
    return {
      get matches() {
        return query.includes("prefers-color-scheme") ? dark : false;
      },
      media: query,
      addEventListener: (_event: string, cb: () => void) => listeners.get(query)!.add(cb),
      removeEventListener: (_event: string, cb: () => void) => listeners.get(query)!.delete(cb),
    } as unknown as MediaQueryList;
  });
  return {
    setSystemDark(next: boolean) {
      dark = next;
      for (const cb of listeners.get("(prefers-color-scheme: dark)") ?? []) cb();
    },
  };
}

async function renderShell(): Promise<void> {
  // Mirrors production: the inline no-flash script runs in <head>, before the body (and the
  // React tree inside it) exists at all -- so it runs here before mounting, not as a
  // hand-rolled re-implementation of the same resolution logic.
  eval(buildNoFlashScript());

  vi.mocked(currentViewer).mockResolvedValue({ status: "signed-out" } as never);
  vi.mocked(adg.fetchAuthConfig).mockResolvedValue({ ok: true, data: oidc });
  vi.mocked(adg.fetchRuntime).mockResolvedValue({ ok: true, data: production });
  render(await AppShell({ children: <p>page</p> }));
}

beforeEach(() => {
  Object.defineProperty(window, "localStorage", { value: new MemoryStorage(), configurable: true });
  document.documentElement.removeAttribute(THEME_ATTRIBUTE);
  stubMatchMedia(false);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the no-flash theme script in the root layout", () => {
  it("embeds buildNoFlashScript() verbatim in <head>, before the body hydrates", () => {
    type ScriptEl = { type: string; props: { dangerouslySetInnerHTML: { __html: string } } };
    const tree = RootLayout({ children: <p>child</p> }) as unknown as {
      props: { children: Array<{ type: string; props: { children: unknown } }> };
    };
    const head = tree.props.children.find((el) => el.type === "head");
    expect(head).toBeDefined();
    const headChild = head!.props.children as ScriptEl | ScriptEl[];
    const script = Array.isArray(headChild) ? headChild.find((c) => c?.type === "script") : headChild;
    expect(script?.type).toBe("script");
    expect(script?.props.dangerouslySetInnerHTML.__html).toBe(buildNoFlashScript());
  });
});

/** The header's own theme control (a second copy sits in the Menu panel for below 768 px). */
const headerTheme = () => within(document.querySelector(".shell-header") as HTMLElement).getByLabelText("Theme");

describe("the theme toggle, mounted in the real shell", () => {
  it("defaults to \"system\" with nothing in localStorage", async () => {
    await renderShell();
    expect(headerTheme()).toHaveValue("system");
  });

  it("persists a choice to localStorage and applies it to <html>, surviving a fresh mount", async () => {
    await renderShell();

    fireEvent.change(headerTheme(), { target: { value: "dark" } });

    // eslint-disable-next-line no-restricted-properties -- the theme choice is the one thing stored besides column choices
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("dark");
    expect(document.documentElement.getAttribute(THEME_ATTRIBUTE)).toBe("dark");

    // A reload or a new tab is just a fresh mount reading the same localStorage key -- not a
    // continuation of this component's state, so re-rendering from scratch is the right check.
    cleanup();
    await renderShell();
    expect(headerTheme()).toHaveValue("dark");
    expect(document.documentElement.getAttribute(THEME_ATTRIBUTE)).toBe("dark");
  });

  it("follows a live OS theme change while the preference is \"system\"", async () => {
    const media = stubMatchMedia(false);
    await renderShell();

    expect(document.documentElement.getAttribute(THEME_ATTRIBUTE)).toBe("light");

    act(() => media.setSystemDark(true));
    expect(document.documentElement.getAttribute(THEME_ATTRIBUTE)).toBe("dark");
  });

  it("ignores a live OS theme change once the user has picked light or dark explicitly", async () => {
    const media = stubMatchMedia(false);
    await renderShell();

    fireEvent.change(headerTheme(), { target: { value: "light" } });
    act(() => media.setSystemDark(true));

    expect(document.documentElement.getAttribute(THEME_ATTRIBUTE)).toBe("light");
  });
});
