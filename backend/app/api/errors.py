"""The shared error envelope (``ebm.error/1``, B01 C5) beside ADG's existing error bodies.

Every 4xx/5xx body ADG emits gains a sibling ``error{code, message, request_id}``. Nothing
that was there before changes: ``detail`` stays byte-identical (exception E10), and so do the
demo refusal's ``status`` and ``operation``. ``code`` is stable and never renamed
(OQ-B01-18). ``message`` is fixed text per code -- never exception text, SQL or echoed input
(architecture §5) -- because ``detail`` already carries the specifics for existing clients.
``request_id`` is the ``X-Request-ID`` of the same response (C6).

Readiness (``/health/ready`` 503) is exempt: its body is the C11 readiness body, which is a
normal route answer and never passes through here.
"""

from __future__ import annotations

import json
import logging
import re
import uuid
from typing import Any, Final

from fastapi import FastAPI, Request
from fastapi.exception_handlers import (
    http_exception_handler,
    request_validation_exception_handler,
)
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from starlette.datastructures import Headers
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.middleware.cors import CORSMiddleware
from starlette.types import Receive, Scope, Send

from app.db import is_statement_timeout

__all__ = [
    "MESSAGES",
    "REQUEST_ID_HEADER",
    "REQUEST_ID_PATTERN",
    "error_response",
    "install_envelope_handlers",
    "request_id_for",
]

logger = logging.getLogger("adg.api")

REQUEST_ID_HEADER: Final = "X-Request-ID"
#: C6: an inbound id is adopted only if it matches; otherwise the server generates one.
REQUEST_ID_PATTERN: Final = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

#: The code catalogue (contracts.md C5, OQ-B01-18) with its safe message.
MESSAGES: Final[dict[str, str]] = {
    "validation_failed": "The request is not valid; detail says what to correct.",
    "invalid_cursor": "The cursor is not one this endpoint issued. Repeat the request without it.",
    "invalid_sort": "The sort is not one this list offers; detail names the keys it does.",
    "sort_not_available": (
        "This list cannot be completely ordered by that key here; the previous order stands."
    ),
    "not_found": "The requested resource was not found.",
    "method_not_allowed": "This method is not allowed on this path.",
    "conflict": "The request conflicts with the current state.",
    "forbidden": "The caller is not permitted to do this.",
    "unauthenticated": "Authentication is required.",
    "demo_only": "This operation is not available in the demo environment.",
    "not_implemented": "ADG does not perform this operation.",
    "service_unavailable": "A dependency this request needs is unavailable.",
    # C18. Neutral on purpose: a command may have committed before a later read timed out.
    "query_timeout": (
        "The request took too long and was stopped. A change it asked for may or may not "
        "have been made: read it again before retrying."
    ),
    "internal_error": "An internal error occurred.",
}

_BY_STATUS: Final[dict[int, str]] = {
    401: "unauthenticated",
    403: "forbidden",
    404: "not_found",
    405: "method_not_allowed",
    409: "conflict",
    422: "validation_failed",
    500: "internal_error",
    501: "not_implemented",
    503: "service_unavailable",
}


def request_id_for(request: Request) -> str:
    """The id ``request_context`` assigned, or a new one where that middleware did not run."""
    value = getattr(request.state, "request_id", None)
    if not isinstance(value, str):
        value = uuid.uuid4().hex
        request.state.request_id = value
    return value


def _code_for(status_code: int) -> str:
    # shortcut: ADG emits no other error status today; a new one gets a stable http_<n> code
    # until it is named in the catalogue.
    return _BY_STATUS.get(status_code, f"http_{status_code}")


def error_response(
    request: Request,
    status_code: int,
    content: dict[str, Any],
    code: str | None = None,
    headers: dict[str, str] | None = None,
    details: list[dict[str, Any]] | None = None,
) -> JSONResponse:
    """``content`` unchanged, plus the C5 ``error`` member (``details``: value-free objects)."""
    code = code or _code_for(status_code)
    envelope: dict[str, Any] = {
        "code": code,
        "message": MESSAGES.get(code, "The request could not be completed."),
        "request_id": request_id_for(request),
    }
    if details:
        envelope["details"] = details
    return JSONResponse(
        status_code=status_code, content={**content, "error": envelope}, headers=headers
    )


async def _with_envelope(request: Request, response: Response, code: str | None = None) -> Response:
    """FastAPI's own rendering of an error, plus ``error``: ``detail`` bytes are FastAPI's."""
    if response.status_code < 400 or not isinstance(response, JSONResponse):
        return response
    content = json.loads(bytes(response.body))
    headers = {
        k: v
        for k, v in response.headers.items()
        if k.lower() not in {"content-length", "content-type"}
    }
    return error_response(request, response.status_code, content, code=code, headers=headers)


class EnvelopedCORSMiddleware(CORSMiddleware):
    """Starlette's CORS middleware, with a refused preflight in the C5 envelope.

    Starlette answers a refused preflight itself, as 400 text/plain, before any route or
    exception handler runs. The refusal keeps its status, its CORS headers and its text
    (as ``detail``); only the body becomes the envelope. Everything else is unchanged.
    """

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        headers = Headers(scope=scope) if scope["type"] == "http" else None
        if (
            headers is None
            or scope["method"] != "OPTIONS"
            or "origin" not in headers
            or "access-control-request-method" not in headers
        ):
            await super().__call__(scope, receive, send)
            return
        response = self.preflight_response(request_headers=headers)
        if response.status_code >= 400:
            kept = {
                k: v
                for k, v in response.headers.items()
                if k.lower() not in {"content-length", "content-type"}
            }
            detail = bytes(response.body).decode()
            request = Request(scope)
            response = error_response(
                request, response.status_code, {"detail": detail}, headers=kept
            )
        await response(scope, receive, send)


def install_envelope_handlers(app: FastAPI) -> None:
    """The handlers ADG lacked (contracts.md C5): routing, auth and validation errors, and the
    last-resort 500. Registered before the domain handlers, which call :func:`error_response`."""

    @app.exception_handler(StarletteHTTPException)
    async def _http_exception(request: Request, exc: StarletteHTTPException) -> Response:
        return await _with_envelope(request, await http_exception_handler(request, exc))

    @app.exception_handler(RequestValidationError)
    async def _request_validation(request: Request, exc: RequestValidationError) -> Response:
        return await _with_envelope(
            request, await request_validation_exception_handler(request, exc)
        )

    @app.exception_handler(Exception)
    async def _unhandled(request: Request, exc: Exception) -> Response:
        # Runs in Starlette's outermost error middleware, outside request_context, so it sets
        # the request id header itself. The exception is logged, never returned.
        request_id = request_id_for(request)
        if is_statement_timeout(exc):
            # C18 (review n1): a cancelled statement that something wrapped in its own error
            # is still the deadline, never a 500. The bare DBAPIError has its own handler.
            logger.warning("api.query_timeout", extra={"request_id": request_id})
            response = error_response(
                request, 503, {"detail": MESSAGES["query_timeout"]}, code="query_timeout"
            )
        else:
            logger.exception("api.unhandled_error", extra={"request_id": request_id})
            response = error_response(request, 500, {"detail": "Internal Server Error"})
        response.headers[REQUEST_ID_HEADER] = request_id
        return response
