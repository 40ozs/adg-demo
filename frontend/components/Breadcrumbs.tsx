"use client";

import type { JSX } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useSyncExternalStore } from "react";

import { usePendingNav } from "@/components/PendingNav";
import { composerQuery } from "@/lib/access-view";
import { drawsOwnTrail, trailFor, type TrailCrumb } from "@/lib/breadcrumbs";
import { rememberedFragment, rememberFragment } from "@/lib/list-return";

/**
 * The one breadcrumb component (D-ADG-12). A crumb that is a list page returns to the list as it was left: its
 * link carries the remembered filters, search, sort and page, and the list restores its columns and scroll.
 */
const noSubscription = () => () => undefined;

function CrumbLink({ crumb, className, label }: { crumb: TrailCrumb & { href: string }; className?: string; label?: string }): JSX.Element {
  // The server and the first client render show the plain link; the remembered fragment joins it after hydration.
  const fragment = useSyncExternalStore(
    noSubscription,
    () =>
      crumb.composer === true
        ? composerQuery(window.location.pathname, window.location.search)
        : crumb.list === true
          ? rememberedFragment(crumb.href)
          : "",
    () => "",
  );
  return (
    <Link href={`${crumb.href}${fragment}`} {...(className === undefined ? {} : { className })}>
      {label ?? crumb.label}
    </Link>
  );
}

export function Breadcrumbs({ crumbs }: { crumbs: readonly { label: string; href: string | null; list?: boolean; composer?: boolean }[] }): JSX.Element | null {
  if (crumbs.length === 0) {
    return null;
  }
  // A record page (Overview > list > record) also offers "Back to <list>", right-aligned, which restores the list as it was left.
  // The parent is the crumb before the record; where that is not a list (a directory sits inside a share), the nearest list before it.
  const earlier = crumbs.length >= 3 ? crumbs.slice(1, -1) : [];
  const parent = earlier.filter((crumb) => crumb.list === true).pop();
  const back = parent !== undefined && parent.href !== null && crumbs[crumbs.length - 1]?.href === null ? { ...parent, href: parent.href } : null;
  return (
    <div className="breadcrumb-row">
      <nav className="breadcrumb" aria-label="Location">
        <ol>
          {crumbs.map((crumb, index) => (
            <li key={`${index}-${crumb.label}`}>
              {crumb.href !== null ? (
                <CrumbLink crumb={{ ...crumb, href: crumb.href }} />
              ) : (
                <span aria-current="page">{crumb.label}</span>
              )}
            </li>
          ))}
        </ol>
      </nav>
      {back !== null && <CrumbLink crumb={back} className="breadcrumb-back" label={`Back to ${back.label}`} />}
    </div>
  );
}

// The current record's name, when its page knows it: a page says it with <CrumbLeaf>, the shell's trail shows it.
// `within` names the list the record belongs to when that is narrower than the section (an identity is a user or a group).
interface Leaf {
  readonly label: string;
  readonly within: { readonly label: string; readonly href: string } | null;
}
let leaf: Leaf | null = null;
const listeners = new Set<() => void>();
const setLeaf = (next: Leaf | null) => {
  leaf = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Names the current page's record in the trail ("Identity" becomes the person's name), and the list it belongs to
 * when the page knows it: the trail's section crumb then returns to that list as the reader left it. Renders nothing.
 */
export function CrumbLeaf({ label, within }: { label: string; within?: { label: string; href: string } }): null {
  const listLabel = within?.label;
  const listHref = within?.href;
  useEffect(() => {
    setLeaf({ label, within: listLabel !== undefined && listHref !== undefined ? { label: listLabel, href: listHref } : null });
    return () => {
      setLeaf(null);
    };
  }, [label, listLabel, listHref]);
  return null;
}

/** The list a record page named as its own (a user page names Users), for the sidebar's current item. */
export const useRecordList = (): { label: string; href: string } | null =>
  useSyncExternalStore(subscribe, () => leaf?.within ?? null, () => null);

/** The trail for the page being shown, from the route map; nothing on Overview or on a page with its own trail. */
export function RouteBreadcrumbs(): JSX.Element | null {
  const pathname = usePathname() ?? "/";
  const pending = usePendingNav();
  const moving = pending?.page === true; // to another page: its trail at once, not the record name of the page being left
  const named = useSyncExternalStore(subscribe, () => (moving ? null : leaf), () => null);
  const path = moving ? pending.to : pathname;
  const trail = drawsOwnTrail(path) ? null : trailFor(path, named?.label);
  // The section crumb (the one before the record) becomes the narrower list the page named.
  const within = named?.within ?? null;
  const crumbs =
    trail !== null && within !== null && trail.length >= 2
      ? trail.map((crumb, index) => (index === trail.length - 2 ? { label: within.label, href: within.href, list: true } : crumb))
      : trail;
  return crumbs === null ? null : <Breadcrumbs crumbs={crumbs} />;
}

/**
 * Remembers, for every list path, the fragment it had when the reader followed a link away from it (a capture-phase
 * click: the address is still the list's). Mounted once, in the shell. Renders nothing.
 */
export function ListStateMemory(): null {
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if ((event.target as Element | null)?.closest("a[href]") !== null) {
        rememberFragment(window.location.pathname + window.location.search, window.location.hash);
      }
    };
    document.addEventListener("click", onClick, true);
    return () => {
      document.removeEventListener("click", onClick, true);
    };
  }, []);
  return null;
}
