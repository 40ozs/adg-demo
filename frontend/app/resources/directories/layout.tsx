import type { Metadata } from "next";
import type { ReactNode } from "react";

import { documentTitle } from "@/lib/nav";

export const metadata: Metadata = { title: documentTitle("Directories") };

export default function DirectoriesLayout({ children }: { children: ReactNode }) {
  return children;
}
