/**
 * Running a stored proposal again, from the browser.
 *
 * The answer to a stale baseline. A proposal measured last week against a state the estate
 * has since moved on from is still the proposal; re-running it against what is there now is
 * one request, and it **adds** a result rather than replacing one — so "this change was safe
 * on Monday and takes access away today" stays available as two results rather than being
 * overwritten by the newer half.
 *
 * Still nothing is applied. The row written is ADG's own record of an answer.
 */

import type { NextResponse } from "next/server";

import { REQUEST_ID_HEADER, refusal, relayData, relayFailure, requestIdFor } from "@/lib/api/relay";

import { evaluateSimulation } from "@/lib/api/adg";
import { currentSession } from "@/lib/auth/current";
import { crossSiteRefusal, isSameOrigin } from "@/lib/auth/origin";

export async function POST(
  request: Request,
  context: { params: Promise<{ simulationId: string }> },
): Promise<NextResponse> {
  const requestId = requestIdFor(request);
  if (!isSameOrigin(request)) {
    return crossSiteRefusal(requestId);
  }
  const session = await currentSession();
  if (session === null) {
    return refusal(401, "unauthenticated", "Your session has ended. Sign in again to continue.", requestId);
  }
  const { simulationId } = await context.params;
  const result = await evaluateSimulation(session.accessToken, simulationId, { [REQUEST_ID_HEADER]: requestId });

  if (result.ok) {
    return relayData(result.data, requestId, { status: 201, upstreamId: result.requestId });
  }
  return relayFailure(result.failure, requestId);
}
