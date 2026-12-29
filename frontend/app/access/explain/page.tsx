import type { Metadata } from "next";

import { AccessWorkspace } from "@/components/AccessWorkspace";
import { documentTitle } from "@/lib/nav";

export const metadata: Metadata = { title: documentTitle("Access explanation") };

/**
 * A bookmarked explanation link (D-ADG-13): the same workspace as `/access`, opened on the Answer view. The composer
 * is the only entry point; this address stays so existing links and tickets keep resolving to the same result.
 */
export default function AccessExplanationPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return AccessWorkspace({ searchParams, defaultView: "answer" });
}
