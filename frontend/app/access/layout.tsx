import type { Metadata } from "next";
import type { ReactNode } from "react";

import { sectionTitle } from "@/lib/nav";

// An access question names identities and paths in its address: none of it may leave for another origin in a Referer.
export const metadata: Metadata = { title: sectionTitle("access"), referrer: "same-origin" };

export default function AccessLayout({ children }: { children: ReactNode }) {
  return children;
}
