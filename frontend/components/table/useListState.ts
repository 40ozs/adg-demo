// PORT: copied from CSW frontend/src/components/table/useListState.ts @ 0663c96 (sha256 d9b72ec39ec1abc40a965521ba9b93be87104607bd88167e0f5d6cf814ca91dd).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
"use client";

/**
 * A table's list state, held in the URL fragment (contract §8.1.6) or, for a table that does not own the address, in
 * memory. Reading validates every value (`readState`); anything ignored is corrected in place with `replaceState`
 * and reported once as `corrected`, so a "Link corrected" notice can name it. User changes push a history entry
 * (back and forward restore them); search typing and corrections replace it.
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { defaultState, type ListState, readState, type StateSpec, writeState } from "@/lib/table/state";

const listeners = new Set<() => void>();
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
  };
}
const hash = () => window.location.hash;
const noHash = () => "";

function navigate(fragment: string, replace: boolean): void {
  const url = `${window.location.pathname}${window.location.search}${fragment}`;
  if (replace) window.history.replaceState(window.history.state, "", url);
  else window.history.pushState(window.history.state, "", url);
  for (const listener of listeners) listener();
}

export interface ListStateHandle {
  readonly state: ListState;
  /** What the address held that was not valid for this table, since the last change the user made. */
  readonly corrected: readonly string[];
  readonly set: (next: ListState, options?: { replace?: boolean }) => void;
  /** Rewrite the address to `next` without a history entry, naming what was ignored (a page beyond the last). */
  readonly correct: (next: ListState, ignored: readonly string[]) => void;
}

export function useListState(spec: StateSpec, inUrl: boolean): ListStateHandle {
  const fragment = useSyncExternalStore(subscribe, inUrl ? hash : noHash, noHash);
  const fromUrl = useMemo(() => readState(spec, fragment), [spec, fragment]);
  const [memory, setMemory] = useState<ListState>(() => defaultState(spec));
  const [corrected, setCorrected] = useState<readonly string[]>([]);
  // Remember what an address held that was ignored: once corrected, the address no longer says.
  const [noted, setNoted] = useState("");
  if (inUrl && fromUrl.ignored.length > 0 && noted !== fragment) {
    setNoted(fragment);
    setCorrected((c) => [...new Set([...c, ...fromUrl.ignored])]);
  }
  useEffect(() => {
    if (inUrl && fromUrl.ignored.length > 0) navigate(writeState(spec, fromUrl.state, window.location.hash), true);
  }, [inUrl, spec, fromUrl]);

  const set = useCallback(
    (next: ListState, { replace = false } = {}) => {
      setCorrected([]);
      if (inUrl) navigate(writeState(spec, next, window.location.hash), replace);
      else setMemory(next);
    },
    [inUrl, spec],
  );
  const correct = useCallback(
    (next: ListState, ignored: readonly string[]) => {
      setCorrected((c) => [...new Set([...c, ...ignored])]);
      if (inUrl) navigate(writeState(spec, next, window.location.hash), true);
      else setMemory(next);
    },
    [inUrl, spec],
  );
  return { state: inUrl ? fromUrl.state : memory, corrected, set, correct };
}
