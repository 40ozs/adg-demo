/**
 * The collection status for a page that shows no collection notice of its own.
 *
 * Null in a demo: the accepted demo's collection health is "failed" by design, so a notice there would change it.
 * Everywhere else the caller gets the API's answer, read or not.
 */

import "server-only";

import { fetchCollectionStatus, fetchRuntime } from "@/lib/api/adg";
import type { ApiResult } from "@/lib/api/client";
import type { CollectionStatus } from "@/lib/contracts";

export async function collectionStatusOutsideDemo(token: string): Promise<ApiResult<CollectionStatus> | null> {
  const runtime = await fetchRuntime();
  return runtime.ok && runtime.data.runtime_mode === "demo" ? null : fetchCollectionStatus(token);
}
