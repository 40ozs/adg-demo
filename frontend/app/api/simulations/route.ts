/**
 * Storing a proposal from the browser.
 *
 * The sibling of `preview/route.ts`, and the only difference between them is that this one
 * writes two rows into ADG's own `simulations` tables. It still writes nothing to Active
 * Directory, to a share, or to an NTFS descriptor: there is no code path from here to a
 * Windows object.
 *
 * A name is required, here as well as in the API. A stored proposal with no name is a row in
 * a listing nobody can identify later, which is the same as not having stored it.
 */

import type { NextResponse } from "next/server";

import { REQUEST_ID_HEADER, refusal, relayData, relayFailure, requestIdFor } from "@/lib/api/relay";

import { storeSimulation } from "@/lib/api/adg";
import { currentSession } from "@/lib/auth/current";
import { crossSiteRefusal, isSameOrigin } from "@/lib/auth/origin";
import type { SimulationRequestBody } from "@/lib/simulation";

interface StoreBody extends SimulationRequestBody {
  name?: unknown;
  description?: unknown;
}

export async function POST(request: Request): Promise<NextResponse> {
  const requestId = requestIdFor(request);
  if (!isSameOrigin(request)) {
    return crossSiteRefusal(requestId);
  }
  const session = await currentSession();
  if (session === null) {
    return refusal(401, "unauthenticated", "Your session has ended. Sign in again to continue.", requestId);
  }

  const body = (await request.json().catch(() => null)) as StoreBody | null;
  if (body === null || !Array.isArray(body.changes)) {
    return refusal(400, "validation_failed", "A proposal is a list of changes. Send at least one.", requestId);
  }
  if (typeof body.name !== "string" || body.name.trim() === "") {
    return refusal(400, "validation_failed", "Name the proposal. A stored proposal nobody can identify is not stored.", requestId);
  }

  const result = await storeSimulation(session.accessToken, {
    changes: body.changes,
    ...(body.scope ? { scope: body.scope } : {}),
    ...(body.bounds ? { bounds: body.bounds } : {}),
    name: body.name,
    ...(typeof body.description === "string" && body.description.trim() !== ""
      ? { description: body.description }
      : {}),
  }, { [REQUEST_ID_HEADER]: requestId });

  if (result.ok) {
    return relayData(result.data, requestId, { status: 201, upstreamId: result.requestId });
  }
  return relayFailure(result.failure, requestId);
}
