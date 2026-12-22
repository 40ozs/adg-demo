/**
 * Editing and removing one watch from the browser.
 *
 * Same reasoning as the sibling route: the generic `/api/adg` proxy forwards GET only, so
 * the writes a page may make are individually declared rather than admitted by a prefix.
 *
 * **The kind and the key cannot be edited**, here or in the API. Re-pointing a watch would
 * silently re-attribute every alert already raised under it, and the history would then say
 * a directory was edited when it was not. Deleting and creating one is the honest version,
 * and deleting a watch keeps the alerts it raised.
 */

import { NextResponse } from "next/server";

import { REQUEST_ID_HEADER, refusal, relayData, relayFailure, requestIdFor } from "@/lib/api/relay";

import { deleteWatch, updateWatch } from "@/lib/api/adg";
import { currentSession } from "@/lib/auth/current";
import { crossSiteRefusal, isSameOrigin } from "@/lib/auth/origin";

interface UpdateBody {
  label?: unknown;
  triggers?: unknown;
  cooldown_seconds?: unknown;
  enabled?: unknown;
  notes?: unknown;
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ watchId: string }> },
): Promise<NextResponse> {
  const requestId = requestIdFor(request);
  if (!isSameOrigin(request)) {
    return crossSiteRefusal(requestId);
  }
  const session = await currentSession();
  if (session === null) {
    return unauthenticated(requestId);
  }
  const { watchId } = await context.params;
  const body = (await request.json().catch(() => null)) as UpdateBody | null;
  if (body === null) {
    return refusal(400, "validation_failed", "Expected a JSON body.", requestId);
  }

  const result = await updateWatch(session.accessToken, watchId, {
    ...(typeof body.label === "string" ? { label: body.label } : {}),
    ...(Array.isArray(body.triggers) &&
    body.triggers.every((item): item is string => typeof item === "string")
      ? { triggers: body.triggers }
      : {}),
    ...(typeof body.cooldown_seconds === "number"
      ? { cooldown_seconds: body.cooldown_seconds }
      : {}),
    ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
    ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
  }, { [REQUEST_ID_HEADER]: requestId });

  if (result.ok) {
    return relayData(result.data, requestId, { upstreamId: result.requestId });
  }
  return relayFailure(result.failure, requestId);
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ watchId: string }> },
): Promise<NextResponse> {
  const requestId = requestIdFor(request);
  if (!isSameOrigin(request)) {
    return crossSiteRefusal(requestId);
  }
  const session = await currentSession();
  if (session === null) {
    return unauthenticated(requestId);
  }
  const { watchId } = await context.params;
  const result = await deleteWatch(session.accessToken, watchId, { [REQUEST_ID_HEADER]: requestId });

  if (result.ok) {
    return new NextResponse(null, { status: 204, headers: { [REQUEST_ID_HEADER]: requestId } });
  }
  return relayFailure(result.failure, requestId);
}

function unauthenticated(requestId: string): NextResponse {
  return refusal(401, "unauthenticated", "Your session has ended. Sign in again to continue.", requestId);
}
