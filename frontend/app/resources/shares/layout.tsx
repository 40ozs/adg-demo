import type { Metadata } from "next";
import type { ReactNode } from "react";

import { documentTitle } from "@/lib/nav";

export const metadata: Metadata = { title: documentTitle("Shares") };

export default function SharesLayout({ children }: { children: ReactNode }) {
  return children;
}
