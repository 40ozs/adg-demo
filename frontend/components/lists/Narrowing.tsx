"use client";

/**
 * Narrowing of an evaluate-all list (owner section 2): the parameters the server supports to cut the candidates a
 * list is computed from (`server` and `path_prefix` for directories, `server` and `share` for shares). It is a filter:
 * it lives in the URL fragment under `narrow.<id>` (a dotted key belongs to no table, so the list's own state keeps it
 * untouched), is restored on return like every other fragment value, shows as a removable chip, and is sent with
 * every request of the list, sorted ones and later pages included. Changing it restarts at page 1.
 */
import { useMemo, useState, useSyncExternalStore } from "react";

export interface NarrowingSpec {
  /** The API parameter. */
  readonly id: string;
  readonly label: string;
  readonly placeholder: string;
}

const PREFIX = "narrow.";
const MAX_LENGTH = 1024;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/;

function subscribe(listener: () => void): () => void {
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
  };
}
const hash = () => window.location.hash;
const noHash = () => "";

export type NarrowingValues = Readonly<Record<string, string>>;

export function useNarrowing(specs: readonly NarrowingSpec[]): { values: NarrowingValues; apply: (next: NarrowingValues) => void } {
  const fragment = useSyncExternalStore(subscribe, hash, noHash);
  const values = useMemo(() => {
    const params = new URLSearchParams(fragment.replace(/^#/, ""));
    const found: Record<string, string> = {};
    for (const spec of specs) {
      const text = (params.get(PREFIX + spec.id) ?? "").trim();
      if (text !== "" && text.length <= MAX_LENGTH && !CONTROL.test(text)) found[spec.id] = text;
    }
    return found;
  }, [fragment, specs]);
  const apply = (next: NarrowingValues) => {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    for (const spec of specs) {
      const text = (next[spec.id] ?? "").trim();
      if (text === "") params.delete(PREFIX + spec.id);
      else params.set(PREFIX + spec.id, text);
    }
    // A cursor and a page belong to the narrowing they were issued under.
    params.delete("page");
    const text = params.toString();
    window.history.pushState(window.history.state, "", `${window.location.pathname}${window.location.search}${text === "" ? "" : `#${text}`}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  return { values, apply };
}

/** "server fs01, path_prefix \\fs01\data": the narrowing in words, for the empty state. */
export const describeNarrowing = (specs: readonly NarrowingSpec[], values: NarrowingValues): string =>
  specs.filter((s) => values[s.id] !== undefined).map((s) => `${s.label.toLowerCase()} ${values[s.id]}`).join(", ");

export function NarrowingPanel({ specs, values, apply, what }: { specs: readonly NarrowingSpec[]; values: NarrowingValues; apply: (next: NarrowingValues) => void; what: string }) {
  // Remount when the address changes the values (back, forward, a restored link), so the fields never show stale text.
  return <NarrowingForm key={JSON.stringify(values)} specs={specs} values={values} apply={apply} what={what} />;
}

function NarrowingForm({ specs, values, apply, what }: { specs: readonly NarrowingSpec[]; values: NarrowingValues; apply: (next: NarrowingValues) => void; what: string }) {
  const [draft, setDraft] = useState<Record<string, string>>({ ...values });
  const active = specs.filter((s) => values[s.id] !== undefined);
  return (
    <div className="dt">
      <form
        className="toolbar"
        role="group"
        aria-label={`Narrow the ${what}`}
        onSubmit={(event) => {
          event.preventDefault();
          apply(draft);
        }}
      >
        {specs.map((s) => (
          <label key={s.id} className="fl">
            {s.label}
            <input
              type="text"
              name={s.id}
              value={draft[s.id] ?? ""}
              placeholder={s.placeholder}
              maxLength={MAX_LENGTH}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setDraft((d) => ({ ...d, [s.id]: value }));
              }}
            />
          </label>
        ))}
        <button type="submit">Narrow</button>
      </form>
      {active.length > 0 ? (
        <div className="resultbar">
          {active.map((s) => (
            <span key={s.id} className="chip">
              Narrowed to {s.label.toLowerCase()}: <b>{values[s.id]}</b>
              <button
                type="button"
                className="x"
                aria-label={`Remove narrowing ${s.label}`}
                onClick={() => {
                  apply({ ...values, [s.id]: "" });
                }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
