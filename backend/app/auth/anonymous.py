"""Anonymous read-only access to the public synthetic demo (D-ADG-10B).

One opt-in path beside the bearer path. A request is anonymous only when **all** of these hold.
Conditions 1 to 3 are re-evaluated on every request from server-side state that no request can
change; the database marker behind condition 3 is re-read at most every
:data:`MARKER_RECHECK_SECONDS` (see :meth:`AnonymousGate.marker_ok`):

1. ``ADG_ANONYMOUS_DEMO_ACCESS`` is on (default off).
2. The deployment is an exported demo release (``Settings.is_demo_release``: runtime mode
   ``demo`` plus a release record), which :class:`~app.config.Settings` already refuses to
   combine with collectors, executors, outbound sinks or privileged accounts.
3. The application lifespan has finished ``require_release_build`` and ``verify_demo_startup``
   (the database is named and marked as a demo database); ``app.state.anonymous_demo_verified``.
4. The request carries **no** ``Authorization`` header and no collector key. A bad credential is
   never downgraded to a public answer: it keeps today's 401.
5. ``(method, matched route template)`` is in :data:`ANONYMOUS_ALLOWLIST`, and every query
   parameter it carries is one that operation declares for anonymous callers.
6. The request is inside the anonymous limits (query bounds, page size, rate, concurrency).

The result is :data:`ANONYMOUS_PRINCIPAL`: a fixed, immutable, non-persisted identity holding
:data:`ANONYMOUS_CAPABILITIES`, a strict subset of the viewer role. The ordinary capability
check (``requires``) still runs after it, so the allowlist and the capability are two gates in
series. Anything not admitted falls through to the unchanged 401 an unauthenticated caller gets.

See ``i-adg/SEC/DESIGN.md`` in the EBM UI/UX register for the threat table.
"""

from __future__ import annotations

import asyncio
import logging
import math
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping
from types import MappingProxyType
from typing import Any, Final, NoReturn

from fastapi import HTTPException, Request, status

from app.auth.client_identity import client_key
from app.auth.principal import AuthenticatedPrincipal
from app.auth.roles import Capability, Role, capabilities_for
from app.config import Settings
from app.runtime_mode import RuntimeMode

__all__ = [
    "ANONYMOUS_ALLOWLIST",
    "ANONYMOUS_CAPABILITIES",
    "ANONYMOUS_PRINCIPAL",
    "ANONYMOUS_SCOPE_KEY",
    "MARKER_RECHECK_SECONDS",
    "AnonymousGate",
]

logger = logging.getLogger("adg.auth.anonymous")

#: What an anonymous visitor may hold: exactly what the Overview's reads need, a strict subset
#: of the viewer role (checked below at import, so a role-table edit cannot widen it silently).
ANONYMOUS_CAPABILITIES: Final[frozenset[Capability]] = frozenset(
    {Capability.RISKS_READ, Capability.CHANGES_READ, Capability.COLLECTORS_READ}
)
if not capabilities_for(frozenset({Role.VIEWER})) >= ANONYMOUS_CAPABILITIES:  # pragma: no cover
    raise RuntimeError("ANONYMOUS_CAPABILITIES must be a subset of the viewer role.")

ANONYMOUS_PRINCIPAL: Final = AuthenticatedPrincipal(
    subject="anonymous",
    source="anonymous",
    roles=frozenset(),
    granted=ANONYMOUS_CAPABILITIES,
    display_name="Anonymous visitor",
)

_NO_PARAMETERS: Final[frozenset[str]] = frozenset()
_WINDOW: Final[frozenset[str]] = frozenset({"from", "to"})

#: The only operations an anonymous caller may perform: (method, route template) mapped to the
#: query parameters (by alias) that operation accepts anonymously. A code constant, not
#: configuration, so no environment variable widens it. The template is the matched route's own
#: ``path``, never the raw URL. Every entry is a read the Overview makes, with exactly the
#: parameters the Overview sends: any other parameter is refused (422), so a parameter added to
#: a route later is not anonymous until it is added here on purpose.
ANONYMOUS_ALLOWLIST: Final[Mapping[tuple[str, str], frozenset[str]]] = MappingProxyType(
    {
        ("GET", "/auth/me"): _NO_PARAMETERS,
        ("GET", "/api/v1/collection/status"): _NO_PARAMETERS,
        ("GET", "/api/v1/risks/summary"): _NO_PARAMETERS,
        ("GET", "/api/v1/risks/rules"): _NO_PARAMETERS,
        ("GET", "/api/v1/changes/summary"): _WINDOW,
        ("GET", "/api/v1/changes"): _WINDOW | {"limit"},
    }
)

#: The signed-out ``/auth/me`` probe has a budget of its own, so page views of ``/login`` and
#: crawlers cannot drain the data-read budget.
PROBE_TEMPLATE: Final = "/auth/me"

#: Scope key set on every request that reaches the gate's decision (admitted or refused), so one
#: middleware can mark every such response uncacheable whatever the handler returned.
ANONYMOUS_SCOPE_KEY: Final = "adg.anonymous"

#: How long a marker check stays good. Bounds how long a database that stops being a demo
#: database keeps being served anonymously.
MARKER_RECHECK_SECONDS: Final = 30.0

#: A request presenting either of these is a credential attempt, never anonymous.
_CREDENTIAL_HEADERS: Final = ("authorization", "x-adg-collector-key")
MAX_QUERY_BYTES: Final = 1024
_MAX_BUCKET_KEYS: Final = 10_000


class _TokenBuckets:
    """A bounded table of token buckets: ``per_minute`` tokens, refilled continuously."""

    def __init__(self, per_minute: int, clock: Callable[[], float]) -> None:
        self._capacity = float(per_minute)
        self._rate = per_minute / 60.0
        self._clock = clock
        self._state: OrderedDict[str, tuple[float, float]] = OrderedDict()

    def take(self, key: str) -> float:
        """0.0 when a token was taken, else the seconds until one is available."""
        now = self._clock()
        tokens, stamp = self._state.pop(key, (self._capacity, now))
        tokens = min(self._capacity, tokens + (now - stamp) * self._rate)
        wait = 0.0
        if tokens >= 1.0:
            tokens -= 1.0
        else:
            wait = (1.0 - tokens) / self._rate
        self._state[key] = (tokens, now)
        while len(self._state) > _MAX_BUCKET_KEYS:  # bounded memory: evict the least recent
            self._state.popitem(last=False)
        return wait


class AnonymousGate:
    """The decision for one deployment. Built once by ``create_app`` when the setting is on.

    ``admit`` and ``release`` run on the event loop with no ``await`` between the check and the
    update, so the counters need no lock. State is per process (see DESIGN.md section 6).
    """

    def __init__(
        self,
        settings: Settings,
        *,
        clock: Callable[[], float] = time.monotonic,
        verify: Callable[[Any], Awaitable[object]] | None = None,
    ) -> None:
        self._page_cap = settings.anonymous_demo_max_page_limit
        self._max_concurrency = settings.anonymous_demo_max_concurrency
        self._global = _TokenBuckets(settings.anonymous_demo_global_rate_per_minute, clock)
        self._probe = _TokenBuckets(settings.anonymous_demo_probe_rate_per_minute, clock)
        self._clients = _TokenBuckets(settings.anonymous_demo_client_rate_per_minute, clock)
        self._inflight = 0
        self._clock = clock
        # The startup check, given the request database; None means "no re-check available".
        self._verify = verify
        self._verified_at: float | None = None
        self._marker_is_demo = False
        self._recheck_lock = asyncio.Lock()

    @property
    def inflight(self) -> int:
        return self._inflight

    @staticmethod
    def active(request: Request) -> bool:
        """Conditions 1 to 3, from the application's own state. Contradiction means off."""
        settings: Settings = request.app.state.settings
        return (
            settings.anonymous_demo_access
            and settings.runtime_mode is RuntimeMode.DEMO
            and settings.is_demo_release
            and getattr(request.app.state, "anonymous_demo_verified", False) is True
        )

    def admit(self, request: Request) -> AuthenticatedPrincipal | None:
        """The anonymous principal for this request, or ``None`` (then the 401 path applies).

        Raises 422 or 429 for an allowlisted anonymous request outside the limits. When it
        returns the principal a concurrency slot is held: the caller must :meth:`release`.
        """
        if not self.active(request):
            return None
        if any(name in request.headers for name in _CREDENTIAL_HEADERS):
            return None
        template = getattr(request.scope.get("route"), "path", None)
        parameters = (
            ANONYMOUS_ALLOWLIST.get((request.method, template))
            if isinstance(template, str)
            else None
        )
        if parameters is None:
            return None

        request.scope[ANONYMOUS_SCOPE_KEY] = True  # uncacheable even if refused below
        self._check_bounds(request, parameters)
        settings: Settings = request.app.state.settings
        # Cheapest and most local refusals first, so a refused request spends no token that
        # another visitor needs: concurrency (no token), then the caller's own bucket, and only
        # then the shared one.
        if self._inflight >= self._max_concurrency:
            self._refuse_busy(request, retry_after=1)
        identity = client_key(request.headers, settings)
        if identity is not None:
            self._check_rate(self._clients.take(identity), request)
        shared = self._probe if template == PROBE_TEMPLATE else self._global
        self._check_rate(shared.take("*"), request)
        self._inflight += 1
        return ANONYMOUS_PRINCIPAL

    def release(self) -> None:
        self._inflight = max(0, self._inflight - 1)

    def mark_verified(self) -> None:
        """Startup verification just passed: the marker check is good for the next interval."""
        self._verified_at = self._clock()
        self._marker_is_demo = True

    async def marker_ok(self, request: Request) -> bool:
        """Whether the database still says it is the demo database (D-ADG-10B, R1 and R6).

        Runs the same check as startup (:func:`~app.demo_mode.lifecycle.verify_demo_startup`) at
        most once per :data:`MARKER_RECHECK_SECONDS`, whatever the traffic, and caches the answer
        either way. A failed check, or any error reaching the database, answers ``False`` (the
        caller then gives the ordinary 401) until a later check passes. The application
        configuration and mode are checked on every request by :meth:`active`; this is what
        covers the database changing underneath a running process.
        """
        if self._verify is None:
            return True
        if self._is_fresh():
            return self._marker_is_demo
        async with self._recheck_lock:
            if self._is_fresh():  # another request refreshed it while this one waited
                return self._marker_is_demo
            try:
                await self._verify(request.app.state.database)
                self._marker_is_demo = True
            except Exception:
                self._marker_is_demo = False
                logger.warning("auth.anonymous.marker_check_failed", exc_info=False)
            self._verified_at = self._clock()
            return self._marker_is_demo

    def _is_fresh(self) -> bool:
        return (
            self._verified_at is not None
            and self._clock() - self._verified_at < MARKER_RECHECK_SECONDS
        )

    def _check_bounds(self, request: Request, parameters: frozenset[str]) -> None:
        if len(request.scope.get("query_string", b"")) > MAX_QUERY_BYTES:
            self._refuse(request, f"The query string is longer than {MAX_QUERY_BYTES} bytes.")
        if not set(request.query_params.keys()) <= parameters:
            self._refuse(request, "A query parameter on this request is not available anonymously.")
        limits = request.query_params.getlist("limit")
        if not limits:
            return
        value = limits[0]
        if len(limits) > 1 or not (value.isascii() and value.isdigit()) or len(value) > 6:
            self._refuse(request, "limit must be one whole number.")
        if not 1 <= int(value) <= self._page_cap:
            self._refuse(
                request,
                f"An anonymous request may ask for at most {self._page_cap} items per page.",
            )

    def _check_rate(self, wait: float, request: Request) -> None:
        if wait > 0.0:
            self._refuse_busy(request, retry_after=math.ceil(wait))

    @staticmethod
    def _refuse(request: Request, detail: str) -> NoReturn:
        _log(request, "bounds")
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail=detail)

    @staticmethod
    def _refuse_busy(request: Request, *, retry_after: int) -> NoReturn:
        _log(request, "rate")
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many anonymous requests. Wait a moment and try again, or sign in.",
            headers={"Retry-After": str(max(1, retry_after))},
        )


def _log(request: Request, reason: str) -> None:
    # No address, header or query is logged: only that the limit fired.
    logger.info(
        "auth.anonymous.refused",
        extra={"request_id": getattr(request.state, "request_id", None), "reason": reason},
    )
