"""ADG FastAPI application factory."""

from __future__ import annotations

import logging
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request, Response, status
from fastapi.responses import JSONResponse
from sqlalchemy.exc import DBAPIError
from sqlalchemy.exc import TimeoutError as PoolTimeout

from app import OPENAPI_VERSION, __version__
from app.api import DEMO_PUBLIC_PATHS, PUBLIC_PATHS, build_api_router
from app.api.errors import (
    MESSAGES,
    REQUEST_ID_HEADER,
    REQUEST_ID_PATTERN,
    EnvelopedCORSMiddleware,
    error_response,
    install_envelope_handlers,
)
from app.api.pagination import InvalidCursor
from app.auth.anonymous import ANONYMOUS_SCOPE_KEY, AnonymousGate
from app.auth.dependencies import install_auth
from app.auth.revocations import load_revocations
from app.auth.token_buckets import TokenBuckets
from app.config import Settings, get_settings
from app.contracts.ebm import decorate as decorate_openapi
from app.contracts.query import declare as declare_queries
from app.contracts.query import document_query_timeouts, document_request_ids
from app.db import REQUEST_STATEMENT_TIMEOUT_MS, Database, is_statement_timeout, request_started
from app.demo_mode.lifecycle import verify_demo_startup
from app.demo_mode.policy import (
    DEMO_ONLY_STATUS,
    SIMULATION_NOTICE,
    DemoOnlyRefusal,
    Treatment,
    effective_policy,
)
from app.demo_mode.providers import observation_source_for
from app.demo_mode.release import require_release_build
from app.domain import DomainValidationError
from app.governance.generation import CampaignTooLarge
from app.governance.repository import ScopeTooLarge
from app.governance.service import (
    GovernanceConflict,
    GovernanceForbidden,
    GovernanceNotFound,
    NotHomogeneous,
)
from app.ingestion.service import IngestionConflict, RunNotFound
from app.listing import InvalidSort, SortNotAvailable
from app.logging_config import configure_logging
from app.remediation.errors import (
    RemediationConflict,
    RemediationDisabled,
    RemediationForbidden,
    RemediationNotFound,
)

logger = logging.getLogger("adg.api")

#: Set on every response of a demo deployment, so a client, a proxy log or a screenshot of
#: the network tab can tell synthetic answers from real ones.
RUNTIME_MODE_HEADER = "X-ADG-Runtime-Mode"
#: Set on a demo deployment's response to a simulated (treatment B) operation.
DEMO_NOTICE_HEADER = "X-ADG-Demo-Notice"
#: The notice as a header can carry it: header values are latin-1, and the notice's em dash is
#: not. The response body and the runbook keep the notice as written.
DEMO_NOTICE_HEADER_VALUE = SIMULATION_NOTICE.replace("—", "-")


def create_app(settings: Settings | None = None) -> FastAPI:
    """Build the ADG API application.

    Passing ``settings`` explicitly is what lets tests exercise alternate environments
    without mutating process-wide state.
    """
    resolved = settings or get_settings()
    resolved.refuse_unnamed_development_auth()
    configure_logging(
        level=resolved.log_level,
        log_format=resolved.log_format,
        service=resolved.app_name,
        environment=resolved.environment,
        version=__version__,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        app.state.settings = resolved
        # The request-serving engine, the only one with the C18 statement deadline.
        app.state.database = Database(resolved, statement_timeout_ms=REQUEST_STATEMENT_TIMEOUT_MS)
        if resolved.is_demo:
            # Before the first request, as every other startup refusal is: a demo whose dataset
            # cannot load, or whose database is not marked demo, does not start. The exception
            # propagates out of the lifespan and the server exits naming the reason.
            if resolved.demo_release_record.strip():
                # A deployment of an exported release whose record is unreadable or invalid,
                # or whose build is not the commit the record names, does not start rather
                # than misreport what it is (C1/C4).
                require_release_build(resolved.demo_release_record.strip())
            metadata = await verify_demo_startup(resolved, app.state.database)
            logger.warning(
                "api.startup.demo_mode",
                extra={"dataset": metadata.key, "organization": metadata.company_name},
            )
            # Last, so that it is true only once everything above has passed: a process whose
            # demo verification failed never gets here (D-ADG-10B, DESIGN.md section 3).
            app.state.anonymous_demo_verified = resolved.anonymous_demo_access
            if app.state.anonymous_gate is not None:
                app.state.anonymous_gate.mark_verified()
        if resolved.is_development_auth:
            # Before the first request: a token signed out before a restart stays refused.
            await load_revocations(app.state.database, app.state.token_verifier.revocations)
        logger.info(
            "api.startup",
            extra={
                "environment": resolved.environment,
                "version": __version__,
                "runtime_mode": resolved.runtime_mode.value,
            },
        )
        try:
            yield
        finally:
            await app.state.database.dispose()
            logger.info("api.shutdown")

    # The interactive docs and the schema document list every address the API has, and answer
    # without a token. A demo is public and synthetic; a production deployment does not
    # publish them. app.openapi() still works, for the contract tools and the tests.
    docs = resolved.is_demo
    app = FastAPI(
        title="ADG API",
        summary="Windows-domain share-access auditing and governance",
        version=OPENAPI_VERSION,
        lifespan=lifespan,
        docs_url="/docs" if docs else None,
        redoc_url="/redoc" if docs else None,
        openapi_url="/openapi.json" if docs else None,
        swagger_ui_oauth2_redirect_url="/docs/oauth2-redirect" if docs else None,
    )
    app.state.settings = resolved
    # Chosen once, here, from configuration. In demo mode the collector source is never built.
    app.state.observation_source = observation_source_for(resolved)
    # Verifier and claims mapping are built once here, not per request: the OIDC
    # verifier owns the JWKS cache.
    install_auth(app, resolved)
    # Anonymous read-only demo access (D-ADG-10B): no gate at all unless opted in, and the gate
    # stays inactive until the lifespan has verified the demo database.
    app.state.anonymous_gate = (
        AnonymousGate(resolved, verify=lambda database: verify_demo_startup(resolved, database))
        if resolved.anonymous_demo_access
        else None
    )
    app.state.anonymous_demo_verified = False
    # Per-client sign-in limit, public demo only. Memory only; a restart resets it.
    app.state.signin_limiter = (
        TokenBuckets(resolved.dev_auth_signin_limit_per_minute, time.monotonic)
        if resolved.visitor_account is not None
        else None
    )
    if app.state.signin_limiter is not None and not resolved.client_ip_trust:
        # Without a proven client address every visitor shares one bucket: the whole site gets
        # dev_auth_signin_limit_per_minute sign-ins a minute. Right for a local run; on the hosted
        # demo it means ADG_CLIENT_IP_TRUST is off. A Worker secret that differs from this one
        # cannot be seen here (each request then lands in the shared bucket); A7 proves it.
        logger.warning(
            "auth.signin_limit.shared_bucket",
            extra={
                "consequence": "every sign-in shares one limit: set ADG_CLIENT_IP_TRUST and "
                "ADG_CLIENT_IP_EDGE_SECRET (and the Worker's secret) for a per-client limit"
            },
        )

    if resolved.cors_origin_list:
        app.add_middleware(
            EnvelopedCORSMiddleware,
            allow_origins=resolved.cors_origin_list,
            allow_credentials=True,
            allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
            allow_headers=["*"],
            # The demo markers are readable cross-origin, so the web shell can tell a
            # synthetic answer from a real one without a second request.
            expose_headers=[REQUEST_ID_HEADER, RUNTIME_MODE_HEADER, DEMO_NOTICE_HEADER],
        )

    @app.middleware("http")
    async def request_context(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        # C6 (OQ-B01-7): adopt an inbound id only if it matches the shared pattern; anything
        # else is replaced, never echoed.
        inbound = request.headers.get(REQUEST_ID_HEADER, "")
        request_id = inbound if REQUEST_ID_PATTERN.fullmatch(inbound) else uuid.uuid4().hex
        request.state.request_id = request_id
        started = time.perf_counter()
        # C18: the request's database budget starts now (app.db.request_started). Set before
        # call_next, whose task copies this context; reset when the request is answered.
        budget = request_started.set(time.monotonic())
        try:
            response = await call_next(request)
        finally:
            request_started.reset(budget)
        duration_ms = round((time.perf_counter() - started) * 1000, 3)
        response.headers[REQUEST_ID_HEADER] = request_id
        logger.info(
            "http.request",
            extra={
                "request_id": request_id,
                "method": request.method,
                "path": request.url.path,
                "status_code": response.status_code,
                "duration_ms": duration_ms,
            },
        )
        return response

    if resolved.anonymous_demo_access:

        @app.middleware("http")
        async def anonymous_not_cacheable(
            request: Request, call_next: Callable[[Request], Awaitable[Response]]
        ) -> Response:
            # Every response to a request the anonymous gate decided on (200, its own 422 and
            # 429, a handler's own Response): the same URL answers differently with and without
            # a credential, so a shared cache must never keep it. One place, whatever the handler.
            response = await call_next(request)
            if request.scope.get(ANONYMOUS_SCOPE_KEY):
                response.headers["Cache-Control"] = "no-store"
                vary = [v.strip() for v in response.headers.get("Vary", "").split(",") if v.strip()]
                if "authorization" not in {v.casefold() for v in vary}:
                    response.headers["Vary"] = ", ".join([*vary, "Authorization"])
            return response

    if resolved.is_demo:

        @app.middleware("http")
        async def demo_markers(
            request: Request, call_next: Callable[[Request], Awaitable[Response]]
        ) -> Response:
            response = await call_next(request)
            response.headers[RUNTIME_MODE_HEADER] = resolved.runtime_mode.value
            route = request.scope.get("route")
            path = getattr(route, "path", "") or ""
            entry = effective_policy(resolved).get((request.method.upper(), path))
            if entry is not None and entry.treatment is Treatment.SIMULATED:
                response.headers[DEMO_NOTICE_HEADER] = DEMO_NOTICE_HEADER_VALUE
            return response

    install_envelope_handlers(app)
    _install_exception_handlers(app)
    app.include_router(build_api_router(resolved))

    generate_openapi = app.openapi

    def openapi() -> dict[str, Any]:
        # openapi-conventions.md applied in code: EbmError on every documented error, the
        # vendored contract schemas as components, the real security schemes.
        # B17: x-ebm-query from the routes' own parameters, X-Request-ID on every response,
        # and 503 query_timeout on every operation that can reach the request engine (C18).
        if app.openapi_schema is None:
            document = generate_openapi()
            document_query_timeouts(document, app.routes)  # before decorate: EbmError body
            decorate_openapi(document, PUBLIC_PATHS | DEMO_PUBLIC_PATHS)
            declare_queries(document, app.routes)
            document_request_ids(document)
            app.openapi_schema = document
        return app.openapi_schema

    app.openapi = openapi  # type: ignore[method-assign]
    return app


def _install_exception_handlers(app: FastAPI) -> None:
    """Map the domain and ingestion failures onto the status codes the contract promises.

    Registered centrally rather than caught per route, because a collector's retry logic
    branches on the status code: a 422 must never be retried unchanged and a 409 must never
    be retried at all, so a failure that leaked out as a 500 would be retried forever.
    """

    @app.exception_handler(DemoOnlyRefusal)
    async def _demo_only(request: Request, exc: DemoOnlyRefusal) -> JSONResponse:
        # 403: the request may be perfectly formed and perfectly authorized elsewhere; this
        # deployment does not offer the operation. ``detail`` stays a string, as on every
        # other refusal, and ``status`` lets a client tell this one apart without parsing it.
        logger.info(
            "demo.refused",
            extra={
                "request_id": getattr(request.state, "request_id", None),
                "operation": exc.entry.operation,
            },
        )
        return error_response(
            request,
            status.HTTP_403_FORBIDDEN,
            {"status": DEMO_ONLY_STATUS, "operation": exc.entry.operation, "detail": str(exc)},
            code="demo_only",
        )

    @app.exception_handler(DomainValidationError)
    async def _domain_validation(request: Request, exc: DomainValidationError) -> JSONResponse:
        # Every domain message names the offending value and what was expected, so it is
        # returned verbatim: it is written for the operator reading the collector log.
        detail: dict[str, object] = {"message": str(exc)}
        if exc.field is not None:
            detail["field"] = exc.field
        if exc.value is not None:
            detail["value"] = exc.value
        logger.info(
            "api.rejected.invalid_payload",
            extra={"request_id": getattr(request.state, "request_id", None), "field": exc.field},
        )
        return error_response(request, status.HTTP_422_UNPROCESSABLE_ENTITY, {"detail": detail})

    @app.exception_handler(IngestionConflict)
    async def _ingestion_conflict(request: Request, exc: IngestionConflict) -> JSONResponse:
        logger.warning(
            "api.rejected.conflict",
            extra={"request_id": getattr(request.state, "request_id", None)},
        )
        return error_response(request, status.HTTP_409_CONFLICT, {"detail": str(exc)})

    @app.exception_handler(RunNotFound)
    async def _run_not_found(request: Request, exc: RunNotFound) -> JSONResponse:
        return error_response(request, status.HTTP_404_NOT_FOUND, {"detail": str(exc)})

    @app.exception_handler(RemediationNotFound)
    async def _remediation_not_found(request: Request, exc: RemediationNotFound) -> JSONResponse:
        return error_response(request, status.HTTP_404_NOT_FOUND, {"detail": str(exc)})

    @app.exception_handler(RemediationConflict)
    async def _remediation_conflict(request: Request, exc: RemediationConflict) -> JSONResponse:
        # 409 rather than 422, for the reason the governance conflict gives: nothing about the
        # request is wrong. The plan is real, the caller is entitled, and the world has moved.
        # The most important member of this class is the stale-state refusal -- "a change this
        # plan names is no longer what ADG observed" -- and a 422 would send somebody to edit
        # a request that was correct.
        logger.info(
            "remediation.rejected.conflict",
            extra={"request_id": getattr(request.state, "request_id", None)},
        )
        return error_response(request, status.HTTP_409_CONFLICT, {"detail": str(exc)})

    @app.exception_handler(RemediationForbidden)
    async def _remediation_forbidden(request: Request, exc: RemediationForbidden) -> JSONResponse:
        # The separation of duties, not the capability gate -- the capability let the request
        # in. Logged at warning for the reason the governance one is: somebody approving their
        # own change plan is worth seeing, whether it is a client bug or a person trying.
        logger.warning(
            "remediation.denied.separation_of_duties",
            extra={"request_id": getattr(request.state, "request_id", None)},
        )
        return error_response(request, status.HTTP_403_FORBIDDEN, {"detail": str(exc)})

    @app.exception_handler(RemediationDisabled)
    async def _remediation_disabled(request: Request, exc: RemediationDisabled) -> JSONResponse:
        # Unreachable from any route, and registered anyway. If an execution path is ever
        # wired up and the refusing executor does its job, the caller gets a documented "this
        # product does not do that" rather than a 500 that reads like a bug -- and this is one
        # more place a reader finds the posture written down.
        logger.error(
            "remediation.execution_attempted",
            extra={"request_id": getattr(request.state, "request_id", None)},
        )
        return error_response(request, status.HTTP_501_NOT_IMPLEMENTED, {"detail": str(exc)})

    @app.exception_handler(GovernanceNotFound)
    async def _governance_not_found(request: Request, exc: GovernanceNotFound) -> JSONResponse:
        return error_response(request, status.HTTP_404_NOT_FOUND, {"detail": str(exc)})

    @app.exception_handler(GovernanceConflict)
    async def _governance_conflict(request: Request, exc: GovernanceConflict) -> JSONResponse:
        # 409 rather than 422: the request was well-formed and the current state refuses it.
        # "Activate a campaign that is already active" is not something the caller can fix by
        # correcting the body, and telling them it is would send them looking in the wrong
        # place.
        logger.info(
            "governance.rejected.conflict",
            extra={"request_id": getattr(request.state, "request_id", None)},
        )
        return error_response(request, status.HTTP_409_CONFLICT, {"detail": str(exc)})

    @app.exception_handler(GovernanceForbidden)
    async def _governance_forbidden(request: Request, exc: GovernanceForbidden) -> JSONResponse:
        # The assignment gate, not the capability gate -- the capability let the request in.
        # Logged at warning because somebody answering another reviewer's item is worth
        # seeing, whether it is a bug in a client or a person trying.
        logger.warning(
            "governance.denied.not_assigned",
            extra={"request_id": getattr(request.state, "request_id", None)},
        )
        return error_response(request, status.HTTP_403_FORBIDDEN, {"detail": str(exc)})

    @app.exception_handler(NotHomogeneous)
    async def _not_homogeneous(request: Request, exc: NotHomogeneous) -> JSONResponse:
        # 422 rather than 409: the batch itself is the thing that is wrong, and the caller
        # fixes it by selecting a different set. The message names the axis that failed so
        # that "select fewer" is not the only advice a client can give.
        logger.info(
            "governance.rejected.not_homogeneous",
            extra={"request_id": getattr(request.state, "request_id", None)},
        )
        return error_response(request, status.HTTP_422_UNPROCESSABLE_ENTITY, {"detail": str(exc)})

    @app.exception_handler(CampaignTooLarge)
    async def _campaign_too_large(request: Request, exc: CampaignTooLarge) -> JSONResponse:
        return error_response(request, status.HTTP_409_CONFLICT, {"detail": str(exc)})

    @app.exception_handler(ScopeTooLarge)
    async def _scope_too_large(request: Request, exc: ScopeTooLarge) -> JSONResponse:
        return error_response(request, status.HTTP_409_CONFLICT, {"detail": str(exc)})

    @app.exception_handler(DBAPIError)
    async def _query_timeout(request: Request, exc: DBAPIError) -> JSONResponse:
        # C18: a statement past the request deadline (57014) is a 503 with constant text.
        # Database.session has already rolled the transaction back. Any other database
        # error is re-raised and stays the last-resort 500, as before.
        if not is_statement_timeout(exc):
            raise exc
        return _query_timeout_answer(request, "api.query_timeout")

    @app.exception_handler(PoolTimeout)
    async def _pool_timeout(request: Request, exc: PoolTimeout) -> JSONResponse:
        # B19 R3b: no pooled connection within pool_timeout (below the deadline) is the same
        # declared 503 as a cancelled statement, never the catch-all 500. Only this class: it is
        # what the pool raises at checkout, and any other error keeps its own answer.
        return _query_timeout_answer(request, "api.pool_timeout")

    def _query_timeout_answer(request: Request, event: str) -> JSONResponse:
        logger.warning(event, extra={"request_id": getattr(request.state, "request_id", None)})
        return error_response(
            request,
            status.HTTP_503_SERVICE_UNAVAILABLE,
            {"detail": MESSAGES["query_timeout"]},
            code="query_timeout",
        )

    @app.exception_handler(InvalidCursor)
    async def _invalid_cursor(request: Request, exc: InvalidCursor) -> JSONResponse:
        return error_response(
            request,
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            {"detail": str(exc)},
            code="invalid_cursor",
            details=[{"field": "cursor", "issue": exc.reason}],
        )

    @app.exception_handler(InvalidSort)
    async def _invalid_sort(request: Request, exc: InvalidSort) -> JSONResponse:
        return error_response(
            request,
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            {"detail": str(exc)},
            code="invalid_sort",
            details=[
                {"field": exc.field, "issue": "unknown_key", "allowed_keys": list(exc.allowed)}
            ],
        )

    @app.exception_handler(SortNotAvailable)
    async def _sort_not_available(request: Request, exc: SortNotAvailable) -> JSONResponse:
        return error_response(
            request,
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            {"detail": str(exc)},
            code="sort_not_available",
            details=[
                {
                    "field": "sort",
                    "issue": exc.reason,
                    "narrowing": list(exc.narrowing),
                    **exc.facts,
                }
            ],
        )


_app: FastAPI | None = None


def __getattr__(name: str) -> FastAPI:
    """``app.main:app``, built when first asked for rather than on import.

    ``create_app`` refuses a configuration that must not serve; building at import would make
    merely importing this module (tests, the image check) a startup. uvicorn asks for ``app``
    when it serves, which is when the refusal belongs.
    """
    global _app
    if name != "app":
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    if _app is None:
        try:
            _app = create_app()
        except AttributeError as error:
            # uvicorn reads an AttributeError from getattr as 'Attribute "app" not found' and
            # would hide the real failure.
            raise RuntimeError(f"The API could not be created: {error}") from error
    return _app
