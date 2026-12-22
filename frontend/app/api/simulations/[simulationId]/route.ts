/**
 * Removing a stored proposal from the browser.
 *
 * The one destructive operation in this whole feature, and it destroys only proposals: the
 * cascade reaches the evaluations of that proposal and stops, because nothing else in ADG
 * points at either table. No collected fact can be reached from here, and nothing in Windows
 * can.
 *
 * Deleting a proposal is not undoing anything. Nothing was ever applied, so there is nothing
 * to reverse; what goes is ADG's record that somebody asked the question.
 */

import { NextResponse } from "next/server";

import { REQUEST_ID_HEADER, refusal, relayFailure, requestIdFor } from "@/lib/api/relay";

import { deleteSimulation } from "@/lib/api/adg";
import { currentSession } from "@/lib/auth/current";
import { crossSiteRefusal, isSameOrigin } from "@/lib/auth/origin";

export async function DELETE(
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
  const result = await deleteSimulation(session.accessToken, simulationId, { [REQUEST_ID_HEADER]: requestId });

  if (result.ok) {
    return new NextResponse(null, { status: 204, headers: { [REQUEST_ID_HEADER]: requestId } });
  }
  return relayFailure(result.failure, requestId);
}
