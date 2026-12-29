import { AccessWorkspace } from "@/components/AccessWorkspace";

/**
 * Access: the one composer and its one result, with the Answer, Paths and Investigation views
 * (`components/AccessWorkspace.tsx`). An entry point, not a calculator: every effective-access answer is computed by
 * the backend engine and carries its own certainty, and nothing in the browser combines share rights with NTFS rights,
 * expands a group, or decides what a deny means.
 */
export default function AccessPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return AccessWorkspace({ searchParams, defaultView: "answer" });
}
