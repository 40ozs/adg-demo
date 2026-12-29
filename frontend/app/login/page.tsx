import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { documentTitle } from "@/lib/nav";

export const metadata: Metadata = { title: documentTitle("Sign in") };

/**
 * There is no separate sign-in screen: the persona list and Sign in button are in the header of every page.
 * Anything that still sends people here (an old link, the identity provider's error redirect) lands on the Overview,
 * which says what went wrong when the redirect carried an error.
 */
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; detail?: string }>;
}) {
  const { error, detail } = await searchParams;
  const carried = new URLSearchParams();
  if (error !== undefined) carried.set("error", error);
  if (detail !== undefined) carried.set("detail", detail);
  redirect(carried.size === 0 ? "/" : `/?${carried.toString()}`);
}
