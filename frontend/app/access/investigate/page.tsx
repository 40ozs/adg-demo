import type { Metadata } from "next";

import { AccessWorkspace } from "@/components/AccessWorkspace";
import { documentTitle } from "@/lib/nav";

export const metadata: Metadata = { title: documentTitle("Access investigation") };

/**
 * A bookmarked investigation link (D-ADG-13): the same workspace as `/access`, opened on the Investigation view, so
 * every investigation URL, demo-guide link and walkthrough anchor keeps working.
 */
export default function AccessInvestigationPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return AccessWorkspace({ searchParams, defaultView: "investigation" });
}
