import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * B1 guard. vitest does not apply the React Server Components boundary, so a server file that imports a function (or
 * constant) from a "use client" module passes here and fails in the production build with
 * "Attempted to call findingHref() from the server" (/risks?finding=<key> was a 500). This test finds the import
 * statically: a file without "use client" may import from a "use client" module only a component (an UpperCase name)
 * or a type.
 */
const ROOT = resolve(__dirname, "..");
const SKIP = new Set(["node_modules", ".next", "tests", "vendor", ".open-next", "out"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

const isClient = (source: string): boolean => /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/.*\n\s*)*["']use client["']/.test(source);

function resolveModule(from: string, spec: string): string | null {
  const base = spec.startsWith("@/") ? join(ROOT, spec.slice(2)) : spec.startsWith(".") ? resolve(from, "..", spec) : null;
  if (base === null) return null;
  for (const candidate of [`${base}.tsx`, `${base}.ts`, join(base, "index.tsx"), join(base, "index.ts")]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* next */
    }
  }
  return null;
}

/** Value (non-type) names imported by name from a module specifier. */
function namedValueImports(source: string): { spec: string; names: string[] }[] {
  const found: { spec: string; names: string[] }[] = [];
  for (const match of source.matchAll(/import\s+(?!type\b)\{([^}]*)\}\s+from\s+["']([^"']+)["']/g)) {
    const names = (match[1] ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== "" && !part.startsWith("type "))
      .map((part) => (part.split(/\s+as\s+/)[0] ?? "").trim());
    found.push({ spec: match[2] ?? "", names });
  }
  return found;
}

export function offenders(files: readonly string[], read: (path: string) => string): string[] {
  const bad: string[] = [];
  for (const file of files) {
    const source = read(file);
    if (isClient(source)) continue;
    for (const { spec, names } of namedValueImports(source)) {
      const target = resolveModule(file, spec);
      if (target === null || !isClient(read(target))) continue;
      for (const name of names) if (!/^[A-Z][A-Za-z0-9]*$/.test(name) || /^[A-Z0-9_]+$/.test(name)) bad.push(`${file} imports ${name} from the client module ${spec}`);
    }
  }
  return bad;
}

describe("server files do not call into \"use client\" modules", () => {
  it("none imports a function or constant from one", () => {
    const files = walk(ROOT);
    expect(offenders(files, (path) => readFileSync(path, "utf8"))).toEqual([]);
  });

  it("the guard sees the ff508cf mistake (a server page importing findingHref from FindingsList)", () => {
    const fake: Record<string, string> = {
      [join(ROOT, "app/x/page.tsx")]: 'import { FindingsList, findingHref } from "@/components/lists/FindingsList";',
      [join(ROOT, "components/lists/FindingsList.tsx")]: '"use client";\nexport const findingHref = (k: string) => k;',
    };
    expect(offenders(Object.keys(fake), (path) => fake[path] ?? "")).toEqual([
      `${join(ROOT, "app/x/page.tsx")} imports findingHref from the client module @/components/lists/FindingsList`,
    ]);
  });
});
