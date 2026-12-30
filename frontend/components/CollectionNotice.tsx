import type { JSX } from "react";

import { CoverageCaveat } from "@/components/Banners";
import { collectionStatusOutsideDemo } from "@/lib/collection-notice";
import { collectionCaveat } from "@/lib/state";

/**
 * The collection notice for a page that shows no other coverage caveat: what `coverageCaveat` says about the API's verdict
 * and its age, or that the status could not be read. Nothing in a demo, whose collection health is "failed" by design, and
 * nothing when the account may not read it (the page's own refusal says so). Pages call it as
 * `{await CollectionNotice({ token })}` so their output stays a plain element tree.
 */
export async function CollectionNotice({ token }: { token: string }): Promise<JSX.Element | null> {
  const status = await collectionStatusOutsideDemo(token);
  if (status === null) {
    return null;
  }
  return <CoverageCaveat caveat={collectionCaveat(status)} />;
}
