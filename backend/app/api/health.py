"""Liveness and readiness endpoints.

``/health/live`` answers "is this process running?" and must never touch a dependency.
``/health/ready`` answers "can this process serve traffic?" and therefore probes
PostgreSQL. Orchestrators use the two differently: a failing liveness check restarts the
container, a failing readiness check only removes it from rotation.

Both answer without a token, so their bodies say only what a monitor needs: no version, no
server name or address, no error text. The reason a dependency is down goes to the server log
(through the log handler's redaction), never to the caller.
"""

from __future__ import annotations

import logging
from typing import Literal

from fastapi import APIRouter, Request, Response, status
from pydantic import BaseModel, Field

from app.db import EXPECTED_SCHEMA_REVISION, ConnectivityResult, Database

logger = logging.getLogger("adg.api.health")

router = APIRouter(prefix="/health", tags=["health"])


class LivenessResponse(BaseModel):
    status: Literal["alive"] = "alive"


class DependencyStatus(BaseModel):
    name: str
    ok: bool
    latency_ms: float


class ReadinessResponse(BaseModel):
    status: Literal["ready", "not_ready"]
    runtime_mode: str = Field(description="production or demo. Fixed by deployment.")
    data_source: str = Field(description="collectors, or synthetic on a demo deployment.")
    dependencies: list[DependencyStatus]


@router.get("/live", response_model=LivenessResponse, summary="Liveness probe")
async def live() -> LivenessResponse:
    return LivenessResponse()


@router.get(
    "/ready",
    response_model=ReadinessResponse,
    summary="Readiness probe",
    responses={503: {"model": ReadinessResponse, "description": "A dependency is unavailable"}},
)
async def ready(request: Request, response: Response) -> ReadinessResponse:
    database: Database = request.app.state.database
    result = await database.check_connectivity()
    # The schema-revision check (B01 C11) needs the database; when it is unreachable that is
    # the one failure worth reporting, and probing again would only double the wait.
    revision = (
        await database.check_schema_revision(EXPECTED_SCHEMA_REVISION)
        if result.ok
        else ConnectivityResult(ok=False, latency_ms=0.0)
    )

    if not result.ok:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        # The detail is in the message too: the text log format prints only the message.
        logger.warning(
            "health.ready.dependency_unavailable dependency=postgresql error=%s",
            result.error,
            extra={"dependency": "postgresql", "error": result.error},
        )
    elif not revision.ok:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        logger.warning(
            "health.ready.schema_revision_mismatch dependency=alembic_head error=%s",
            revision.error,
            extra={"dependency": "alembic_head", "error": revision.error},
        )

    mode = request.app.state.settings.runtime_mode
    return ReadinessResponse(
        status="ready" if result.ok and revision.ok else "not_ready",
        runtime_mode=mode.value,
        data_source=mode.data_source,
        dependencies=[
            DependencyStatus(
                name="postgresql",
                ok=result.ok,
                latency_ms=result.latency_ms,
            ),
            DependencyStatus(
                name="alembic_head",
                ok=revision.ok,
                latency_ms=revision.latency_ms,
            ),
        ],
    )
