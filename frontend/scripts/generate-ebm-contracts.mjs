#!/usr/bin/env node
/**
 * Generate `lib/ebm-contracts.generated.ts`: TypeScript types for the shared ebm-contracts
 * (C1-C4 runtime info and capabilities, C10 operation status, C14 scenarios and guides,
 * C15 entity references, C16 personas, C17 query declarations, C19 explanations and evidence
 * refs, C5/C7 error and page meta) and the routes that answer with them.
 *
 * Sources, all committed: the `Ebm*` components of `docs/contracts/v1/openapi.json` (the vendored
 * schemas as the API publishes them; `openapi.demo.json` carries the same components and adds the
 * demo-only routes), and `backend/vendor/ebm-contracts/query-capabilities.schema.json` for C17,
 * which is an operation extension (`x-ebm-query`) and so has no component.
 *
 * Only the shape is typed. Conditional rules (`if`/`then`), patterns, bounds and `not` stay
 * runtime contract rules that TypeScript cannot express; the backend's contract tests own them.
 *
 *   npm run contracts:generate            rewrite the file
 *   node scripts/generate-ebm-contracts.mjs --check   exit 1 when the file is stale
 *                                         (run by tests/contracts.test.ts)
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repo = (path) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const OUTPUT = fileURLToPath(new URL("../lib/ebm-contracts.generated.ts", import.meta.url));
const SOURCES = {
  openapi: "docs/contracts/v1/openapi.json",
  demo: "docs/contracts/v1/openapi.demo.json",
  query: "backend/vendor/ebm-contracts/query-capabilities.schema.json",
};
const readJson = (path) => JSON.parse(readFileSync(repo(path), "utf-8"));

const pascal = (name) => name.replace(/(^|[_-])([a-z0-9])/g, (_, __, c) => c.toUpperCase());
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const CONDITIONAL_ONLY = new Set(["if", "then", "else", "not", "description", "title", "$comment"]);
// A oneOf/anyOf/allOf member that adds a type, not only a constraint on the outer one.
const isTyped = (s) =>
  s === true ||
  (typeof s === "object" &&
    ["type", "$ref", "const", "enum", "properties", "items", "oneOf", "anyOf"].some((k) => k in s));

function comment(text, pad) {
  if (!text) return "";
  const lines = String(text).replaceAll("*/", "*\\/").split("\n");
  return `${pad}/**\n${lines.map((l) => `${pad} * ${l}`.trimEnd()).join("\n")}\n${pad} */\n`;
}

function render() {
  const openapi = readJson(SOURCES.openapi);
  const demo = readJson(SOURCES.demo);
  const components = Object.fromEntries(
    Object.entries(openapi.components.schemas).filter(([name]) => name.startsWith("Ebm")),
  );
  const query = readJson(SOURCES.query);
  delete query.$schema; // as the backend embeds the other vendored schemas

  // The contract documents by $id, with the TS name of each root.
  const docs = new Map();
  for (const [name, schema] of Object.entries(components)) {
    if (schema.$id) docs.set(schema.$id, { name, schema });
  }
  docs.set(query.$id, { name: "EbmQueryCapabilities", schema: query });

  // Name of every emitted type by "<$id>#<pointer>": the roots, every $def, and the components
  // OpenAPI takes from inside a document (EbmPersonaList is persona's $defs/list).
  const names = new Map();
  const emitted = [];
  for (const [id, { name, schema }] of [...docs].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
    names.set(`${id}#`, name);
    emitted.push({ id, pointer: "", name, schema });
    for (const [def, sub] of Object.entries(schema.$defs ?? {})) {
      const component = Object.entries(components).find(
        ([, c]) => !c.$id && JSON.stringify(c) === JSON.stringify(sub),
      );
      const defName = component ? component[0] : name + pascal(def);
      names.set(`${id}#/$defs/${def}`, defName);
      emitted.push({ id, pointer: `/$defs/${def}`, name: defName, schema: sub });
    }
  }
  const seen = new Set();
  for (const { name } of emitted) {
    if (seen.has(name)) throw new Error(`two contract types would be named ${name}`);
    seen.add(name);
  }
  for (const name of Object.keys(components)) {
    if (!seen.has(name)) throw new Error(`component ${name} is not generated`);
  }

  function resolve(ref, id) {
    const [base, pointer = ""] = ref.split("#");
    const target = base || id;
    const named = names.get(`${target}#${pointer}`);
    if (named) return { named };
    const doc = docs.get(target);
    if (!doc) throw new Error(`unresolvable $ref ${ref}`);
    const schema = pointer
      .split("/")
      .slice(1)
      .reduce((node, key) => node?.[key.replaceAll("~1", "/").replaceAll("~0", "~")], doc.schema);
    if (schema === undefined) throw new Error(`unresolvable $ref ${ref}`);
    return { schema, id: target };
  }

  const union = (types) => [...new Set(types)].join(" | ");

  function ts(s, id, pad) {
    if (s === true) return "unknown";
    if (s === false) return "never";
    if (s.$ref) {
      const r = resolve(s.$ref, id);
      return r.named ?? ts(r.schema, r.id, pad);
    }
    if ("const" in s) return JSON.stringify(s.const);
    if (s.enum) return union(s.enum.map((v) => JSON.stringify(v)));
    const branches = (s.oneOf ?? s.anyOf ?? []).filter(isTyped);
    let type;
    if (branches.length) {
      type = union(branches.map((b) => ts(b, id, pad)));
    } else {
      const kinds = Array.isArray(s.type) ? s.type : s.type ? [s.type] : s.properties ? ["object"] : [];
      type = kinds.length ? union(kinds.map((k) => kind(k, s, id, pad))) : "unknown";
    }
    const extra = (s.allOf ?? [])
      .filter((m) => !Object.keys(m).every((k) => CONDITIONAL_ONLY.has(k)))
      .map((m) => ts(m, id, pad));
    return extra.length ? [type, ...extra].map((t) => (t.includes(" | ") ? `(${t})` : t)).join(" & ") : type;
  }

  function kind(k, s, id, pad) {
    switch (k) {
      case "string":
        return "string";
      case "integer":
      case "number":
        return "number";
      case "boolean":
        return "boolean";
      case "null":
        return "null";
      case "array":
        return `Array<${s.items === undefined ? "unknown" : ts(s.items, id, pad)}>`;
      case "object":
        return object(s, id, pad);
      default:
        throw new Error(`unsupported JSON Schema type ${k}`);
    }
  }

  function object(s, id, pad) {
    const extra = s.additionalProperties ?? true;
    const props = Object.entries(s.properties ?? {});
    if (!props.length) {
      return extra === false ? "Record<string, never>" : `Record<string, ${ts(extra, id, pad)}>`;
    }
    const inner = `${pad}  `;
    const required = new Set(s.required ?? []);
    const lines = props.map(([key, sub]) => {
      const name = IDENTIFIER.test(key) ? key : JSON.stringify(key);
      const optional = required.has(key) ? "" : "?";
      return `${comment(sub?.description, inner)}${inner}${name}${optional}: ${ts(sub, id, inner)};`;
    });
    // Open objects (additionalProperties absent, true or a schema) accept other keys.
    if (extra !== false) lines.push(`${inner}[key: string]: unknown;`);
    return `{\n${lines.join("\n")}\n${pad}}`;
  }

  const out = [
    "// GENERATED by scripts/generate-ebm-contracts.mjs -- do not edit.",
    "// Regenerate with `npm run contracts:generate`; tests/contracts.test.ts fails when stale.",
    `// Sources: ${Object.values(SOURCES).join(", ")}.`,
    "// Shapes only: conditional rules, patterns and bounds stay runtime contract rules.",
    "",
  ];
  for (const { id, name, schema } of emitted) {
    const doc = [schema.title, schema.description].filter(Boolean).join("\n\n");
    out.push(`${comment(doc, "")}export type ${name} = ${ts(schema, id, "")};`, "");
  }

  // The routes whose 200 answer is a whole contract document, keyed "METHOD /path".
  const routes = new Map();
  for (const document of [openapi, demo]) {
    for (const [path, item] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(item)) {
        const ref = operation?.responses?.["200"]?.content?.["application/json"]?.schema?.$ref;
        const name = ref?.split("/").pop();
        if (name in components) routes.set(`${method.toUpperCase()} ${path}`, name);
      }
    }
  }
  out.push(
    "/** The response type of every route that answers 200 with a shared contract document. */",
    "export interface EbmContractRoutes {",
    ...[...routes].sort(([a], [b]) => a.localeCompare(b)).map(([r, n]) => `  ${JSON.stringify(r)}: ${n};`),
    "}",
    "",
  );
  return out.join("\n");
}

const text = render();
if (process.argv.includes("--check")) {
  if (readFileSync(OUTPUT, "utf-8") !== text) {
    console.error(`${OUTPUT} is stale: run \`npm run contracts:generate\` in frontend/.`);
    process.exit(1);
  }
} else {
  writeFileSync(OUTPUT, text, "utf-8");
  console.log(`Wrote ${OUTPUT}`);
}
