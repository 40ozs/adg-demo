/**
 * Static colour test (owner decision B, item 5): every colour in this app's source is a value of the shared
 * token file (tests/fixtures/ebm-design-tokens.json, a byte copy of amendment-03's DESIGN-TOKENS.json), and the
 * theme adapter in app/globals.css maps each role to exactly the token's value, in Light, Dark and System.
 * It fails on the sealed commit, which still carries enterprise-ui's old palette.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import tokens from "./fixtures/ebm-design-tokens.json";

const ROOT = path.resolve(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
const stripCss = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

type Theme = typeof tokens.color.light;
const at = (theme: Theme, route: string): string => route.split(".").reduce((node: unknown, key) => (node as Record<string, unknown>)[key], theme) as string;

/** enterprise-ui role (or this app's own `--c-*` role) -> the token that must supply it. */
const ADAPTER: Record<string, string> = {
  "--eui-color-canvas": "canvas",
  "--eui-color-surface": "surface",
  "--eui-color-surface-raised": "surface",
  "--eui-color-sidebar": "surface",
  "--eui-color-text": "ink",
  "--eui-color-text-secondary": "muted",
  "--eui-color-text-muted": "muted",
  "--eui-color-border": "border",
  "--eui-color-control-border": "borderStrong",
  "--eui-color-header": "header.bg",
  "--eui-color-header-text": "header.ink",
  "--eui-color-primary": "primary.bg",
  "--eui-color-on-primary": "primary.fg",
  "--eui-color-link": "interaction",
  "--eui-color-selected": "selected",
  "--eui-color-selected-text": "interaction",
  "--eui-color-focus": "focus",
  "--eui-color-success": "status.success.fg",
  "--eui-color-success-bg": "status.success.bg",
  "--eui-color-warning": "status.warning.fg",
  "--eui-color-warning-bg": "status.warning.bg",
  "--eui-color-danger": "status.danger.fg",
  "--eui-color-danger-bg": "status.danger.bg",
  "--eui-color-info": "status.info.fg",
  "--eui-color-info-bg": "status.info.bg",
  "--c-surface-subtle": "surfaceSubtle",
  "--c-row-hover": "rowHover",
  "--c-interaction-hover": "interactionHover",
  "--c-link-on-raised": "linkOnRaised",
  "--c-selected-marker": "selectedMarker",
  "--c-primary-hover": "primary.hover",
  "--c-header-focus": "header.focus",
  "--c-chart-accent": "chartAccent",
  "--c-warning-marker": "warningMarker",
  "--c-unknown": "unknown",
  "--c-ok-border": "status.success.border",
  "--c-warn-border": "status.warning.border",
  "--c-bad-border": "status.danger.border",
  "--c-info-border": "status.info.border",
  "--c-neutral": "status.neutral.fg",
  "--c-neutral-bg": "status.neutral.bg",
  "--c-neutral-border": "status.neutral.border",
};

function hexes(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === "string" && /^#[0-9A-Fa-f]{6}$/.test(value)) into.add(value.toUpperCase());
  else if (value && typeof value === "object") for (const v of Object.values(value)) hexes(v, into);
  return into;
}
const TOKEN_HEX = hexes(tokens.color);

function declarations(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} block exists`).toBeGreaterThanOrEqual(0);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("\n}", start));
  const out = new Map<string, string>();
  for (const match of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out.set(match[1]!, match[2]!.trim().toUpperCase());
  return out;
}

function sourceFiles(dir: string, ext: RegExp): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    return entry.isDirectory() ? sourceFiles(rel, ext) : ext.test(entry.name) ? [rel] : [];
  });
}

describe("the theme adapter carries the token values", () => {
  const css = stripCss(read("app/globals.css"));
  const mediaDark = css.slice(css.indexOf("@media (prefers-color-scheme: dark) {\n  :root:not([data-eui-theme]) {"));
  const cases: [string, string, Theme][] = [
    ["Light", ':root[data-eui-theme="light"]', tokens.color.light],
    ["Dark", ':root[data-eui-theme="dark"]', tokens.color.dark],
    ["System, no script, Light", ":root:not([data-eui-theme])", tokens.color.light],
  ];
  for (const [name, selector, theme] of cases) {
    it(`${name}: every role equals its token`, () => {
      const block = declarations(css, selector);
      for (const [variable, route] of Object.entries(ADAPTER)) {
        expect(block.get(variable), `${name} ${variable}`).toBe(at(theme, route).toUpperCase());
      }
    });
  }
  it("System, no script, Dark: the prefers-color-scheme block equals the Dark tokens", () => {
    const block = new Map<string, string>();
    for (const match of mediaDark.slice(0, mediaDark.indexOf("\n  }")).matchAll(/(--[\w-]+):\s*([^;]+);/g)) block.set(match[1]!, match[2]!.trim().toUpperCase());
    for (const [variable, route] of Object.entries(ADAPTER)) expect(block.get(variable), variable).toBe(at(tokens.color.dark, route).toUpperCase());
  });
  it("the header is #00426B with white text in both themes", () => {
    for (const theme of [tokens.color.light, tokens.color.dark]) {
      expect(theme.header.bg).toBe("#00426B");
      expect(theme.header.ink).toBe("#FFFFFF");
    }
  });
});

describe("no other colour literal exists in the source", () => {
  const allowedShadows = [...String(tokens.shadow).matchAll(/rgba\([^)]*\)/g)].map((m) => m[0].replace(/\s/g, ""));
  const NAMED = /\b(white|black|red|green|blue|orange|yellow|gray|grey|silver|navy|teal|purple|pink|brown|maroon|olive|lime|aqua|cyan|magenta|gold)\b/i;

  for (const file of [...sourceFiles("app", /\.css$/), ...sourceFiles("components", /\.css$/)]) {
    it(`${file}: hex values are token values; functions and names are not used`, () => {
      const css = stripCss(read(file));
      for (const [hex] of css.matchAll(/#[0-9A-Fa-f]{3,8}\b/g)) expect(TOKEN_HEX.has(hex.toUpperCase()), `${file}: ${hex} is not a token value`).toBe(true);
      for (const [fn] of css.matchAll(/\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([^)]*\)/gi)) {
        expect(allowedShadows, `${file}: ${fn}`).toContain(fn.replace(/\s/g, ""));
      }
      for (const line of css.split("\n")) {
        if (/^\s*(color|background(-color)?|border(-\w+)*|outline(-color)?|fill|stroke|text-decoration-color|accent-color|caret-color)\s*:/.test(line)) {
          expect(NAMED.test(line.replace(/var\([^)]*\)/g, "")), `${file}: named colour in "${line.trim()}"`).toBe(false);
        }
      }
    });
  }

  it("TypeScript sources hold no colour literal", () => {
    for (const file of [...sourceFiles("app", /\.tsx?$/), ...sourceFiles("components", /\.tsx?$/), ...sourceFiles("lib", /\.tsx?$/)]) {
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
      expect(code.match(/#[0-9A-Fa-f]{6}\b|\b(rgba?|hsla?)\(/g), file).toBeNull();
    }
  });

  it("the forbidden colours never appear, and a light-theme text role is never a too-light colour", () => {
    const css = stripCss(read("app/globals.css")).toUpperCase();
    for (const forbidden of ["#00152E", "#E95FBE"]) expect(css).not.toContain(forbidden);
    const light = declarations(stripCss(read("app/globals.css")), ':root[data-eui-theme="light"]');
    const tooLight = new Set(tokens.forbidden.neverTextOnLight.map((c) => c.toUpperCase()));
    for (const variable of ["--eui-color-text", "--eui-color-text-secondary", "--eui-color-text-muted", "--eui-color-link", "--eui-color-selected-text", "--eui-color-success", "--eui-color-warning", "--eui-color-danger", "--eui-color-info", "--c-neutral", "--c-unknown"]) {
      expect(tooLight.has(light.get(variable) ?? ""), variable).toBe(false);
    }
  });

  it("a chip's text, background and border come from one status tone, and a table sits on a panel with linkOnRaised links", () => {
    const css = stripCss(read("app/globals.css"));
    const block = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      expect(start, selector).toBeGreaterThanOrEqual(0);
      return css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
    };
    const tones: Array<[string, string, string, string]> = [
      [".badge.status-ok", "--ok-surface", "--c-ok-border", "--ok"],
      [".badge.status-warn", "--warn-surface", "--c-warn-border", "--warn"],
      [".badge.status-bad,\n.badge-deny", "--bad-surface", "--c-bad-border", "--bad"],
      [".badge.status-info,\n.badge-explicit", "--info-surface", "--c-info-border", "--eui-color-info"],
      [".badge.status-neutral,\n.badge-allow,\n.badge-inherited", "--c-neutral-bg", "--c-neutral-border", "--c-neutral"],
    ];
    for (const [selector, bg, border, fg] of tones) {
      const body = block(selector);
      expect(body, selector).toContain(`background: var(${bg})`);
      expect(body, selector).toContain(`border-color: var(${border})`);
      expect(body, selector).toContain(`color: var(${fg})`);
    }
    expect(block("table")).toContain("background: var(--surface)");
    expect(block("tbody tr:hover a,\nthead th a")).toContain("color: var(--c-link-on-raised)");
    expect(block("tbody tr:hover > *")).toContain("background: var(--c-row-hover)");
    expect(block(".button-primary")).toContain("background: var(--eui-color-primary)");
    expect(read("components/overview.module.css")).toMatch(/\.counts a:hover \{\s*background: var\(--c-row-hover\)/);
  });
});
