// The CSW modules ADG copies (D-ADG-7), and every place the copy differs from its source.
//
// One entry per module: where it is in CSW's `frontend/` at the pinned commit, where it is in ADG's, and the
// ADG-specific seams as exact text replacements. `port.test.ts` re-derives each ADG file from the vendored snapshot
// under `csw-0663c96/` by applying these seams, so a change to a copied file that is not declared here fails the suite.
// `lines(...)` joins source lines, so a seam can span several without escaping quotes or backticks.

export const CSW_COMMIT = "0663c96";
export const SNAPSHOT_DIR = "tests/parity/csw-0663c96";

// CSW runs every test under jsdom; ADG selects it per file.
const JSDOM = "// @vitest-environment jsdom\n";
const lines = (...parts: string[]) => parts.join("\n");

export interface Seam {
  readonly why: string;
  readonly from: string;
  readonly to: string;
  readonly count?: number;
}
export interface PortedModule {
  readonly csw: string;
  readonly adg: string;
  readonly seams: readonly Seam[];
  /** Lines placed between the provenance header and the copied text (a vitest environment docblock). */
  readonly prelude?: string;
}

export const MODULES: readonly PortedModule[] = [
  { csw: "src/lib/table/prefs.ts", adg: "lib/table/prefs.ts", seams: [] },
  {
    csw: "src/lib/table/sort.ts",
    adg: "lib/table/sort.ts",
    seams: [
      {
        why: "CSW's listSemantics is CSW-only; the three comparison helpers live in ADG's lib/table/compare.ts",
        from: 'import { compareIds, compareSortable, timeKey } from "@/lib/api/listSemantics";',
        to: 'import { compareIds, compareSortable, timeKey } from "@/lib/table/compare";',
      },
    ],
  },
  { csw: "src/lib/table/state.ts", adg: "lib/table/state.ts", seams: [] },
  { csw: "src/lib/table/walk.ts", adg: "lib/table/walk.ts", seams: [] },
  {
    csw: "src/components/table/DataTable.tsx",
    adg: "components/table/DataTable.tsx",
    seams: [
      {
        why: "CSW's Permission union is its own; ADG capabilities are plain strings",
        from: 'import type { Permission } from "@/lib/api/types";\n',
        to: "",
      },
      {
        why: "capability type",
        from: "readonly withheldWithout?: Permission | undefined;",
        to: "readonly withheldWithout?: string | undefined;",
      },
      {
        why: "row expansion (F4, Changes): Fragment",
        from: 'import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";',
        to: 'import { Fragment, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";',
      },
      {
        why: "row expansion: the optional prop (a row opens in place to show its detail)",
        from: lines("  sort,", "  onSort,", "}: {", "  caption: string;"),
        to: lines("  sort,", "  onSort,", "  expansion,", "}: {", "  caption: string;"),
      },
      {
        why: "row expansion: its type and the open rows",
        from: lines("  sort: string;", "  onSort: (next: string) => void;", "}) {", "  const byId = new Map(columns.map((c) => [c.id, c]));"),
        to: lines(
          "  sort: string;",
          "  onSort: (next: string) => void;",
          "  /** A row that opens in place to show its detail (ADG Changes): the toggle is the first column. */",
          "  expansion?: { readonly label: (item: T) => string; readonly render: (item: T) => React.ReactNode } | undefined;",
          "}) {",
          "  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());",
          "  const byId = new Map(columns.map((c) => [c.id, c]));",
        ),
      },
      {
        why: "row expansion: the header cell of the toggle column",
        from: lines("        <thead>", "          <tr>"),
        to: lines(
          "        <thead>",
          "          <tr>",
          "            {expansion ? (",
          '              <th scope="col" className="dt-expand">',
          '                <span className="visually-hidden">Details</span>',
          "              </th>",
          "            ) : null}",
        ),
      },
      {
        why: "row expansion: the toggle cell",
        from: lines("          {rows.map((item) => (", "            <tr key={rowKey(item)}>", "              {visible.map((c) =>"),
        to: lines(
          "          {rows.map((item) => (",
          "            <Fragment key={rowKey(item)}>",
          "            <tr>",
          "              {expansion ? (",
          '                <td className="dt-expand">',
          "                  <button",
          '                    type="button"',
          '                    className="linkbtn"',
          "                    aria-expanded={open.has(rowKey(item))}",
          "                    aria-controls={`${ids}-detail-${rowKey(item)}`}",
          '                    aria-label={`${open.has(rowKey(item)) ? "Hide" : "Show"} details: ${expansion.label(item)}`}',
          "                    onClick={() => {",
          "                      setOpen((was) => {",
          "                        const next = new Set(was);",
          "                        if (!next.delete(rowKey(item))) next.add(rowKey(item));",
          "                        return next;",
          "                      });",
          "                    }}",
          "                  >",
          '                    <span aria-hidden="true">{open.has(rowKey(item)) ? "▾" : "▸"}</span>',
          "                  </button>",
          "                </td>",
          "              ) : null}",
          "              {visible.map((c) =>",
        ),
      },
      {
        why: "row expansion: the detail row, spanning the table",
        from: lines("                ),", "              )}", "            </tr>", "          ))}", "        </tbody>"),
        to: lines(
          "                ),",
          "              )}",
          "            </tr>",
          "            {expansion && open.has(rowKey(item)) ? (",
          "              <tr id={`${ids}-detail-${rowKey(item)}`} className=\"dt-detail\">",
          "                <td colSpan={visible.length + 1}>{expansion.render(item)}</td>",
          "              </tr>",
          "            ) : null}",
          "            </Fragment>",
          "          ))}",
          "        </tbody>",
        ),
      },
      {
        why: "next action (A-7, F9): the notice that a table may not be the whole set names what the reader can do; the prop is the caller's sentence",
        from: lines("  complete = true,", "}: {", "  caption: string;", "  prefsKey: string;"),
        to: lines("  complete = true,", "  nextAction,", "}: {", "  caption: string;", "  prefsKey: string;"),
      },
      {
        why: "next action: the optional prop's type",
        from: lines("  complete?: boolean;", "}) {", "  const [prefs, setPrefs] = useColumnPrefs(prefsKey, columns);"),
        to: lines(
          "  complete?: boolean;",
          "  /** What the reader can do about an incomplete set, said after the notice (ADG: a refusal always names a next action). */",
          "  nextAction?: React.ReactNode;",
          "}) {",
          "  const [prefs, setPrefs] = useColumnPrefs(prefsKey, columns);",
        ),
      },
      {
        why: "next action: said at the end of the notice",
        from: lines("          order the API gave.", "        </p>"),
        to: lines("          order the API gave.{nextAction ? <> {nextAction}</> : null}", "        </p>"),
      },
    ],
  },
  {
    csw: "src/components/table/ListView.tsx",
    adg: "components/table/ListView.tsx",
    seams: [
      {
        why: "R1: a long search hint never sits cut inside the box: the box says Search and the whole hint is muted text under it (needs useId)",
        from: 'import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";',
        to: 'import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";',
      },
      {
        why: "R1: the hint's id",
        from: lines(
          "  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);",
          "  // The search changed elsewhere",
        ),
        to: lines(
          "  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);",
          "  const hintId = useId();",
          "  // The search changed elsewhere",
        ),
      },
      {
        why: "R1: the placeholder is the short word; the described-by points at the hint",
        from: lines("        placeholder={placeholder}", "        value={text}"),
        to: lines(
          '        placeholder={placeholder === undefined ? undefined : "Search"}',
          "        aria-describedby={placeholder === undefined ? undefined : hintId}",
          "        value={text}",
        ),
      },
      {
        why: "R1: the whole hint, under the control",
        from: lines('          if (event.key === "Enter") apply(event.currentTarget.value);', "        }}", "      />", "    </label>"),
        to: lines(
          '          if (event.key === "Enter") apply(event.currentTarget.value);',
          "        }}",
          "      />",
          "      {placeholder === undefined ? null : (",
          '        <span id={hintId} className="search-hint">',
          "          {placeholder}",
          "        </span>",
          "      )}",
          "    </label>",
        ),
      },
      {
        why: "next action (A-7, F9): a browser-side sort refused for length or for a list without a size says how to shorten the list",
        from: 'const server = "the server cannot sort by this column yet. The previous order is kept.";',
        to: 'const server = "the server cannot sort by this column yet. Search or filter to a shorter list, then sort again. The previous order is kept.";',
      },
      {
        why: "next action: a list that changed while it was read can be read again, in less",
        from: "no complete order could be proven. Try again. The previous order is kept.`;",
        to: "no complete order could be proven. Try again, or search or filter first so less has to be read. The previous order is kept.`;",
      },
      {
        why: "next action: a response without a clock cannot be ordered by time; another order, or a reload",
        from: "which this response did not give. The previous order is kept.`;",
        to: "which this response did not give. Choose another order from the Sort menu, or reload the page. The previous order is kept.`;",
      },
      {
        why: "CSW reads its permissions from its SessionProvider; ADG's shell supplies the viewer's capabilities (components/table/permissions.tsx)",
        from: 'import { usePermissions } from "../session";',
        to: 'import { usePermissions } from "./permissions";',
      },
      {
        why: "ADG sort refusal and stale cursor (D-ADG-1, PLAN 1): the Refusal type carries the server's words",
        from: 'type Refusal = { readonly label: string; readonly reason: IncompleteListError["reason"] | "no_clock" | "withheld"; readonly bound: number };',
        to: lines(
          "type Refusal = {",
          "  readonly label: string;",
          '  readonly reason: IncompleteListError["reason"] | "no_clock" | "withheld" | "server";',
          "  readonly bound: number;",
          "  /** The server's own explanation of a refused sort (reason, limit, supported narrowing). */",
          "  readonly text?: string | undefined;",
          "};",
          "",
          "/** What the API refused that the list can recover from (ADG): a sort it cannot answer completely, or a cursor that no longer applies. */",
          "export type ServerRefusal = { readonly kind: \"sort\"; readonly text: string } | { readonly kind: \"cursor\" };",
        ),
      },
      {
        why: "the server's words for a refused sort",
        from: "function refusalText({ label, reason, bound }: Refusal): string {",
        to: lines(
          "function refusalText({ label, reason, bound, text }: Refusal): string {",
          '  if (reason === "server") return text ?? `Sorting by ${label} is not available for this list. The previous order is kept.`;',
        ),
      },
      {
        why: "the binding classifies the API's refusals",
        from: "  readonly isRefusedSearch?: ((error: unknown) => boolean) | undefined;\n}",
        to: lines(
          "  readonly isRefusedSearch?: ((error: unknown) => boolean) | undefined;",
          "  /** A sort the server cannot answer completely keeps the previous order and page; a stale cursor restarts at page 1 (ADG). */",
          "  readonly refusalOf?: ((error: unknown) => ServerRefusal | null) | undefined;",
          "}",
        ),
      },
      {
        why: "keep the previous order and page on a refused sort; restart on a stale cursor",
        from: lines(
          "        // A browser-side sort that cannot be answered in full is refused: the previous order stays, the address",
        ),
        to: lines(
          "        const server = props.refusalOf?.(error) ?? null;",
          "        // A refused sort always takes this branch, whatever changed: the sort, or a narrowing under the same sort.",
          "        // With the sort unchanged there is no previous order to return to, so the list's default order stands.",
          "        const back = lastSort.current !== state.sort ? lastSort.current : defaultSort;",
          '        if (server?.kind === "sort" && back !== state.sort) {',
          '          setRefusal({ label: sortLabel(state.sort), reason: "server", bound: 0, text: server.text });',
          "          set({ ...latest.current, sort: back, page: lastPage.current ?? 1 }, { replace: true });",
          "          return;",
          "        }",
          '        if (server?.kind === "cursor" && state.page > 1) {',
          "          trails.current.clear();",
          '          correct({ ...latest.current, page: 1 }, ["page"]);',
          "          return;",
          "        }",
          "        // A browser-side sort that cannot be answered in full is refused: the previous order stays, the address",
        ),
      },
      {
        why: "a filter with no Any choice (ADG Changes: the window always has a value)",
        from: lines("  readonly options: readonly FilterOption<T>[];", "  readonly defaultValue?: string;", "}"),
        to: lines(
          "  readonly options: readonly FilterOption<T>[];",
          "  readonly defaultValue?: string;",
          '  /** No "Any" choice: one of the options is always chosen (the default when the address names none). */',
          "  readonly required?: boolean;",
          "}",
        ),
      },
      {
        why: "the select of a required filter has no Any",
        from: '                <option value="">Any</option>',
        to: '                {f.required ? null : <option value="">Any</option>}',
      },
      {
        why: "row expansion prop (F4, Changes)",
        from: lines("  readonly refusalOf?: ((error: unknown) => ServerRefusal | null) | undefined;", "}"),
        to: lines(
          "  readonly refusalOf?: ((error: unknown) => ServerRefusal | null) | undefined;",
          "  /** A row that opens in place to show its detail (ADG Changes). */",
          "  readonly expansion?: { readonly label: (item: T) => string; readonly render: (item: T) => React.ReactNode } | undefined;",
          "}",
        ),
      },
      {
        why: "row expansion: pass it to the table",
        from: lines("                rowKey={idOf ?? ((item) => String(shown.items.indexOf(item)))}", "                sort={state.sort}"),
        to: lines(
          "                rowKey={idOf ?? ((item) => String(shown.items.indexOf(item)))}",
          "                expansion={props.expansion}",
          "                sort={state.sort}",
        ),
      },
      {
        why: "the refused sort's column label, for the notice",
        from: "  const trails = useRef(new Map<string, (string | null)[]>());",
        to: lines(
          "  const sortLabel = (value: string) => allSorts.find((o) => o.value === value)?.label ?? value;",
          "  const trails = useRef(new Map<string, (string | null)[]>());",
        ),
      },
    ],
  },
  { csw: "src/components/table/useListState.ts", adg: "components/table/useListState.ts", seams: [] },
  {
    csw: "src/components/table/useScrollRestore.ts",
    adg: "components/table/useScrollRestore.ts",
    seams: [
      {
        why: "the scroll key prefix is a parameter (application id adg)",
        from: "const key = () => `ebm.csw.scroll.${window.location.pathname}${window.location.hash}`;",
        to: lines(
          'export const SCROLL_PREFIX = "ebm.adg.scroll.";',
          "const key = (prefix: string) => `${prefix}${window.location.pathname}${window.location.hash}`;",
        ),
      },
      {
        why: "prefix parameter",
        from: "export function useScrollRestore(enabled: boolean, ready: boolean): void {",
        to: "export function useScrollRestore(enabled: boolean, ready: boolean, prefix: string = SCROLL_PREFIX): void {",
      },
      { why: "prefix parameter", from: "sessionStorage.getItem(key())", to: "sessionStorage.getItem(key(prefix))" },
      { why: "prefix parameter", from: "sessionStorage.setItem(key(),", to: "sessionStorage.setItem(key(prefix)," },
      { why: "prefix parameter", from: "  }, [enabled, ready]);", to: "  }, [enabled, ready, prefix]);" },
    ],
  },
  {
    csw: "src/lib/suite.ts",
    adg: "lib/suite.ts",
    seams: [
      {
        why: "this application is ADG: the switcher lists the others",
        from: lines("export const SUITE_APPS = {", '  adg: "ADG · AD Governance",', '  ogwa: "OGWA · Okta Governance",', "} as const;"),
        to: lines("export const SUITE_APPS = {", '  csw: "CSW · Certificate and Secrets Watch",', '  ogwa: "OGWA · Okta Governance",', "} as const;"),
      },
      {
        why: "example in the header comment",
        from: '`{"demo":{"adg":"https://adg.example/","ogwa":"https://ogwa.example/"}}`',
        to: '`{"demo":{"csw":"https://csw.example/","ogwa":"https://ogwa.example/"}}`',
      },
    ],
  },
  {
    csw: "src/components/SuiteSwitcher.tsx",
    adg: "components/SuiteSwitcher.tsx",
    seams: [
      {
        why: "CSW's static hosted demo has no ADG equivalent (ADG's demo is a runtime mode, not a build)",
        from: 'import { HOSTED_DEMO } from "@/lib/api/hostedDemo";\n',
        to: "",
      },
      {
        why: "no hosted-demo override",
        from: lines(
          '  const environment = HOSTED_DEMO ? "demo" : config.environment;',
          '  const targets = HOSTED_DEMO && config.environment !== null && config.environment !== "demo" ? [] : config.targets;',
        ),
        to: lines("  const { environment, targets } = config;"),
      },
      {
        why: "this application",
        from: 'CSW · Certificate and Secrets Watch <span className="muted">(this application)</span>',
        to: 'ADG · Access auditing and governance <span className="muted">(this application)</span>',
      },
    ],
  },
  {
    csw: "src/components/ThemeToggle.tsx",
    adg: "components/ThemeToggle.tsx",
    seams: [
      {
        why: "R1: a stored Dark must read Dark after a reload (the prerendered select keeps 'System' otherwise); same change as CSW's R1",
        from: 'import { useTheme, type ThemePreference } from "enterprise-ui";\n',
        to: 'import { useTheme, type ThemePreference } from "enterprise-ui";\nimport { useSyncExternalStore } from "react";\n',
      },
      {
        why: "R1: show the stored choice from the first render after hydration",
        from: "  const { preference, setPreference } = useTheme();\n",
        to: lines(
          "  const { preference, setPreference } = useTheme();",
          '  // The page is prerendered with "System"; the stored choice is only known in the browser. Show it from the first render after',
          '  // hydration, so a stored Dark never reads "System" on a dark page (a hydrated select keeps the prerendered option otherwise).',
          "  const hydrated = useSyncExternalStore(",
          "    () => () => undefined,",
          "    () => true,",
          "    () => false,",
          "  );",
          "",
        ),
      },
      { why: "R1: the select's value", from: "value={preference}", to: 'value={hydrated ? preference : "system"}' },
    ],
  },

  // Tests, ported with their modules.
  {
    csw: "src/lib/table/prefs.test.ts",
    prelude: JSDOM,
    adg: "tests/table/prefs.test.ts",
    seams: [
      { why: "tests live under tests/", from: 'from "./prefs";', to: 'from "@/lib/table/prefs";' },
      { why: "application id", from: 'prefsKey("csw", "certificates")', to: 'prefsKey("adg", "findings")' },
      { why: "application id", from: 'toBe("ebm.csw.table.certificates.v1")', to: 'toBe("ebm.adg.table.findings.v1")' },
    ],
  },
  { csw: "src/lib/table/sort.test.ts", adg: "tests/table/sort.test.ts", seams: [{ why: "tests live under tests/", from: 'from "./sort";', to: 'from "@/lib/table/sort";' }] },
  { csw: "src/lib/table/state.test.ts", adg: "tests/table/state.test.ts", seams: [{ why: "tests live under tests/", from: 'from "./state";', to: 'from "@/lib/table/state";' }] },
  { csw: "src/lib/table/walk.test.ts", adg: "tests/table/walk.test.ts", seams: [{ why: "tests live under tests/", from: 'from "./walk";', to: 'from "@/lib/table/walk";' }] },
  {
    csw: "src/components/table/ListView.test.tsx",
    prelude: JSDOM,
    adg: "tests/table/ListView.test.tsx",
    seams: [{ why: "tests live under tests/", from: 'from "./ListView";', to: 'from "@/components/table/ListView";' }],
  },
  { csw: "src/components/table/ListView.localswitch.test.tsx", prelude: JSDOM,
    adg: "tests/table/ListView.localswitch.test.tsx", seams: [] },
  {
    csw: "src/components/table/useScrollRestore.test.tsx",
    prelude: JSDOM,
    adg: "tests/table/useScrollRestore.test.tsx",
    seams: [
      { why: "tests live under tests/", from: 'from "./useScrollRestore";', to: 'from "@/components/table/useScrollRestore";' },
      {
        why: "vitest 2 has no toHaveBeenCalledExactlyOnceWith",
        from: "expect(scrollTo).toHaveBeenCalledExactlyOnceWith(0, 640);",
        to: "expect(scrollTo).toHaveBeenCalledOnce();\n    expect(scrollTo).toHaveBeenCalledWith(0, 640);",
      },
      { why: "scroll key prefix of application adg", from: "ebm.csw.scroll.", to: "ebm.adg.scroll.", count: 3 },
    ],
  },
  {
    csw: "src/components/table/ListView.sort.test.tsx",
    prelude: JSDOM,
    adg: "tests/table/ListView.sort.test.tsx",
    seams: [
      {
        why: "no CSW session: the list's capabilities come from PermissionsProvider",
        from: lines(
          'import { jsonResponse, mockFetch, OPERATOR_SESSION } from "@/test/helpers";',
          'import { IncompleteListError } from "@/lib/table/walk";',
          "",
          'import { SessionProvider } from "../session";',
          'import { StaticTable } from "./DataTable";',
          'import { ListView, type ListViewProps } from "./ListView";',
        ),
        to: lines(
          'import { PermissionsProvider } from "@/components/table/permissions";',
          'import { StaticTable } from "@/components/table/DataTable";',
          'import { ListView, type ListViewProps } from "@/components/table/ListView";',
          'import { IncompleteListError } from "@/lib/table/walk";',
        ),
      },
      {
        why: "capabilities are passed, not fetched",
        from: lines(
          "  // The session is the server's (mocked once per test); the list's own API is a plain function.",
          "  const sessions = new Set<string>();",
          "  const items = server();",
          "  beforeEach(() => {",
          "    sessions.clear();",
          "  });",
          "  function Restricted({ permissions }: { permissions: string[] }) {",
          "    if (!sessions.has(permissions.join())) {",
          "      sessions.add(permissions.join());",
          '      mockFetch({ "GET /api/v1/session": () => jsonResponse({ ...OPERATOR_SESSION, permissions }) });',
          "    }",
          "    return (",
          "      <SessionProvider>",
        ),
        to: lines(
          "  // The capabilities are the viewer's (passed in); the list's own API is a plain function.",
          "  const items = server();",
          "  function Restricted({ permissions }: { permissions: string[] }) {",
          "    return (",
          "      <PermissionsProvider permissions={permissions}>",
        ),
      },
      { why: "capabilities are passed", from: "      </SessionProvider>\n    );\n  }\n\n  it(\"sorts for a caller", to: "      </PermissionsProvider>\n    );\n  }\n\n  it(\"sorts for a caller" },
      {
        why: "capabilities are passed, not fetched",
        from: lines(
          '    mockFetch({ "GET /api/v1/session": () => jsonResponse({ ...OPERATOR_SESSION, permissions: ["inventory:read"] }) });',
          '    window.history.replaceState(null, "", "/#sort=-colour&page=2");',
          "    const fetch = sortingServer();",
          "    render(",
          "      <SessionProvider>",
          "        <Live fetch={fetch} restricted />",
          "      </SessionProvider>,",
        ),
        to: lines(
          '    window.history.replaceState(null, "", "/#sort=-colour&page=2");',
          "    const fetch = sortingServer();",
          "    render(",
          '      <PermissionsProvider permissions={["inventory:read"]}>',
          "        <Live fetch={fetch} restricted />",
          "      </PermissionsProvider>,",
        ),
      },
    ],
  },
  {
    csw: "src/lib/suite.test.ts",
    adg: "tests/table/suite.test.ts",
    seams: [
      { why: "tests live under tests/", from: 'from "./suite";', to: 'from "@/lib/suite";' },
      { why: "this application is ADG; the other suite members are CSW and OGWA", from: "adg:", to: "csw:", count: 3 },
      { why: "other members", from: '["adg"]', to: '["csw"]' },
    ],
  },
  {
    csw: "src/components/SuiteSwitcher.test.tsx",
    prelude: JSDOM,
    adg: "tests/table/SuiteSwitcher.test.tsx",
    seams: [
      { why: "tests live under tests/", from: 'from "./SuiteSwitcher";', to: 'from "@/components/SuiteSwitcher";' },
      { why: "this application", from: "CSW · Certificate and Secrets Watch (this application)", to: "ADG · Access auditing and governance (this application)" },
      { why: "other members", from: "{ adg:", to: "{ csw:" },
    ],
  },
  { csw: "src/components/ThemeToggle.test.tsx", prelude: JSDOM,
    adg: "tests/table/ThemeToggle.test.tsx", seams: [{ why: "tests live under tests/", from: 'from "./ThemeToggle";', to: 'from "@/components/ThemeToggle";' }] },
];
