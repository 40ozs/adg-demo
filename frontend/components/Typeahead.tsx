"use client";

import type { JSX } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { browserGet } from "@/lib/api/browser";
import type { PrincipalListResponse, SearchResults } from "@/lib/contracts";

/**
 * Suggestions for one text field, as an ARIA 1.2 combobox with a listbox popup (editable, list autocomplete).
 *
 * The field stays what it was: a plain text input inside a plain GET form. Whatever is typed is submitted as it is, so a
 * SID or a UNC path pasted in works with no suggestion and with the suggestions down. A suggestion only fills the field
 * with the key the API is anchored on. Keys: Down/Up move through the list (and open it), Enter takes the highlighted
 * suggestion (and otherwise submits the form), Escape closes it, Tab leaves it. The count is announced politely.
 *
 * Sources (substring searches of at least 2 characters, as the API offers them): identities from `/principals?q=` (users and groups), directories
 * from `/search?q=`. A request that fails offers nothing; it never blocks the form.
 */
export type Suggestions = "identity" | "directory";

interface Option {
  readonly value: string;
  readonly label: string;
  readonly detail: string;
}

const MIN = 2;
const SHOWN = 8;
const WAIT_MS = 200;

async function suggest(source: Suggestions, term: string, signal: AbortSignal): Promise<Option[]> {
  if (source === "directory") {
    const found = await browserGet<SearchResults>("/api/v1/search", { q: term }, signal);
    return found.directories.slice(0, SHOWN).map((hit) => ({ value: hit.resource_key, label: hit.path, detail: hit.share_key }));
  }
  const [users, groups] = await Promise.all(
    (["users", "groups"] as const).map((kind) => browserGet<PrincipalListResponse>("/api/v1/principals", { kind, q: term, limit: String(SHOWN) }, signal)),
  );
  return [...(users?.items ?? []), ...(groups?.items ?? [])].slice(0, SHOWN).map((p) => ({
    value: p.key,
    label: p.display_name ?? p.sam_account_name ?? p.sid,
    detail: p.sid,
  }));
}

export function Typeahead({
  id,
  name,
  source,
  defaultValue = "",
  required = false,
  placeholder,
  describedBy,
}: {
  id: string;
  name: string;
  source: Suggestions;
  defaultValue?: string;
  required?: boolean;
  placeholder?: string;
  describedBy?: string;
}): JSX.Element {
  const list = useId();
  const [value, setValue] = useState(defaultValue);
  const [options, setOptions] = useState<readonly Option[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const typed = useRef(false);

  useEffect(() => {
    const term = value.trim();
    // Only text the reader typed asks; a value filled in by a suggestion or the page does not reopen the list.
    if (!typed.current || term.length < MIN) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      suggest(source, term, controller.signal).then(
        (found) => {
          setOptions(found);
          setActive(-1);
          setOpen(true);
        },
        () => {
          // A failure or an abort offers nothing; the typed text is still what is submitted.
        },
      );
    }, WAIT_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [value, source]);

  const choose = (option: Option) => {
    typed.current = false;
    setValue(option.value);
    setOpen(false);
    setActive(-1);
  };
  const shown = open && options.length > 0;

  return (
    <>
      <input
        id={id}
        name={name}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={list}
        aria-activedescendant={shown && active >= 0 ? `${list}-${String(active)}` : undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        required={required}
        placeholder={placeholder}
        value={value}
        onChange={(event) => {
          typed.current = true;
          setValue(event.target.value);
          if (event.target.value.trim().length < MIN) {
            setOptions([]);
            setOpen(false);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            if (options.length === 0) return;
            event.preventDefault();
            setOpen(true);
            const step = event.key === "ArrowDown" ? 1 : -1;
            setActive((at) => (at + step + options.length) % options.length);
          } else if (event.key === "Enter" && shown && active >= 0) {
            event.preventDefault();
            choose(options[active] as Option);
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            setOpen(false);
          }
        }}
        onBlur={() => {
          setOpen(false);
        }}
      />
      <ul id={list} role="listbox" aria-label={source === "identity" ? "Matching identities" : "Matching directories"} className="typeahead" hidden={!shown}>
        {options.map((option, index) => (
          <li
            key={option.value}
            id={`${list}-${String(index)}`}
            role="option"
            aria-selected={index === active}
            className="typeahead-option"
            // mousedown, not click: the input's blur would close the list before a click lands.
            onMouseDown={(event) => {
              event.preventDefault();
              choose(option);
            }}
          >
            <span>{option.label}</span> <span className="muted">{option.detail}</span>
          </li>
        ))}
      </ul>
      <span className="visually-hidden" role="status" aria-live="polite">
        {open ? (options.length === 0 ? "No suggestions; the text you typed is used as it is." : `${String(options.length)} suggestions. Use the up and down arrow keys.`) : ""}
      </span>
    </>
  );
}
