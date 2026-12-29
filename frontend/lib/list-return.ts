/**
 * Return to a list as the reader left it (D-ADG-12): the fragment (filters, search, sort, page) of each list path is
 * remembered in this tab when the reader follows any link away from it, and a breadcrumb back to that list carries
 * it. Column choices are in the table preferences already, and the list's scroll position is restored under its
 * own address (`useScrollRestore`), which the restored fragment reproduces. Browser storage here is the tab's
 * session only, holds an address fragment and nothing else, and a blocked store means a plain link.
 */

const KEY = "ebm.adg.listreturn.";

/**
 * A list is remembered under its path and its identifying query (`/resources/server?key=...`): two servers are two lists.
 * Normalised through URL, so a crumb's href and the browser's own location agree on the spelling.
 */
function listKey(address: string): string {
  const url = new URL(address, "http://list.invalid");
  return `${KEY}${url.pathname}${url.search}`;
}

/** The fragment a list address was last left with (`#sort=…`), or "". */
export function rememberedFragment(address: string): string {
  try {
    const value = sessionStorage.getItem(listKey(address)) ?? "";
    return /^#[^\s]*$/.test(value) ? value : "";
  } catch {
    return "";
  }
}

/** Remember `hash` for `address`; an empty hash forgets it. */
export function rememberFragment(address: string, hash: string): void {
  try {
    if (hash === "" || hash === "#") sessionStorage.removeItem(listKey(address));
    else sessionStorage.setItem(listKey(address), hash);
  } catch {
    // storage unavailable: the return link is a plain link
  }
}
