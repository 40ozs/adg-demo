"""Database connectivity abstraction.

Everything that talks to PostgreSQL goes through :class:`Database`. Keeping the engine
behind a small, explicit surface means later phases can add repositories and unit-of-work
helpers without the API layer importing SQLAlchemy directly, and lets tests substitute a
stub implementation.

This module intentionally contains no schema: tables arrive through Alembic migrations
under ``database/migrations``.
"""

from __future__ import annotations

import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Final

from sqlalchemy import Connection, event, text
from sqlalchemy.exc import DBAPIError, OperationalError, SQLAlchemyError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.config import Settings
from app.runtime import PROACTOR_HINT

#: The Alembic revision this build's code expects the database to be at (B01 C11). Readiness
#: fails when the database is at any other revision. Change it in the commit that adds a
#: revision; ``tests/test_schema_revision.py`` holds it equal to the migration head.
EXPECTED_SCHEMA_REVISION: Final = "0020_dev_token_revocations"

#: C18 (``ebm.deadline/1``, B17, coordinator decision D-23; OD-18 G-9 remediation): the
#: database time budget of one interactive request, counted from the moment the request reached
#: the API (:data:`request_started`). Before every statement on the request engine,
#: ``SET LOCAL statement_timeout`` is set to what is left of it, and once it is spent no further
#: statement is sent (:class:`RequestBudgetSpent`), so a request answers 503 ``query_timeout`` once
#: its database work reaches the budget -- one slow statement or several -- under the web tier's
#: 10-second fetch timeout (``frontend/lib/api/client.ts``), and
#: equal to compare's longest window (``changes/service.py``). ``SET LOCAL`` holds only inside the
#: statement's own transaction: it depends on no connection startup option (the Supabase session
#: pooler drops those: OD-18 G-9, 2026-12-21) and nothing of it outlives the transaction on a
#: pooled connection. Outside a request (startup checks) each statement gets the whole budget.
#: What it bounds is time spent in or waiting for the database (statements, and the pool wait,
#: which comes out of the same budget); a connect (``connect_timeout``) and the Python work
#: between statements are bounded only by their own limits.
#: Only the request-serving engine (:func:`app.main.create_app`) carries it: migrations, the
#: demo reset and status, and the CLIs build their own :class:`Database` without one. Machine
#: sessions on either kind of engine replace it with the ceiling below (B17 R3, see there).
REQUEST_STATEMENT_TIMEOUT_MS: Final = 8_000
#: B17 (review M1, coordinator decision): collector ingestion and the post-run risk and alert
#: pass are machine paths, not interactive requests. No web tier fronts them, and an 8 s cut
#: would leave a large run that never completes and findings that are never raised. They run
#: in :meth:`Database.machine_session`, whose every transaction sets this ceiling instead
#: (``SET LOCAL``; never 0, so a stuck lock wait still ends). Per statement, like the request
#: deadline. Under the collector publisher's default 100 s HTTP timeout
#: (``collector/powershell/common``), so a collector whose single slow statement is cancelled
#: gets the typed 503 rather than its own timeout; a completion of several slow statements can
#: still outlast it. At the demo scale the whole Genesee Press history, every run through these
#: routes and their post-run passes, took 129 s in total on K3s (pg-qual-adg on cf6466f), so
#: one statement is far below this.
#: The two demo operations post their runs through an in-process app
#: (``demo_mode.ingest.apply_generation``), so their ingestion statements carry this ceiling
#: too: ``POST /api/v1/demo/scans`` on the request engine, and the demo reset on its own engine
#: (a bound where it had none). Neither is reachable by a visitor: ``/demo/scans`` needs
#: ``collectors:ingest``, a LIVE_READ_ONLY release refuses it, and a release will not start with
#: a development account that holds ``admin`` or ``collectors:ingest``.
MACHINE_STATEMENT_TIMEOUT_MS: Final = 90_000
#: SQLSTATE ``query_canceled``: a statement stopped by ``statement_timeout`` (or a cancel).
QUERY_CANCELED: Final = "57014"

#: When the current interactive request reached the API (``time.monotonic()``); set by
#: ``app.main``'s request middleware, ``None`` outside a request.
request_started: ContextVar[float | None] = ContextVar("adg_request_started", default=None)


class RequestBudgetSpent(Exception):
    """The request's database budget is spent: the statement was not sent (SQLSTATE 57014, so
    :func:`is_statement_timeout` and the 503 ``query_timeout`` answer treat it as a cancel)."""

    sqlstate = QUERY_CANCELED


#: ``Connection.info`` key: the transaction a machine session took out of the request budget.
_MACHINE_TRANSACTION: Final = "adg_machine_transaction"


@dataclass(frozen=True, slots=True)
class ConnectivityResult:
    """Outcome of a database reachability probe.

    ``error`` is a short, actionable diagnostic suitable for a health endpoint; it never
    contains credentials because the connection string is not echoed back.
    """

    ok: bool
    latency_ms: float
    error: str | None = None


class Database:
    """Owns the async engine and session factory for one application instance."""

    def __init__(
        self,
        settings: Settings,
        *,
        statement_timeout_ms: int | None = None,
        machine_statement_timeout_ms: int = MACHINE_STATEMENT_TIMEOUT_MS,
    ) -> None:
        self._settings = settings
        #: The request budget (ms) every statement of this engine is bounded by, or None.
        self.statement_timeout_ms = statement_timeout_ms
        #: The per-statement ceiling of :meth:`machine_session` transactions.
        if not 0 < machine_statement_timeout_ms <= 120_000:
            # M1: never 0 (unbounded) and at most 120 s, for any caller.
            raise ValueError(
                f"machine ceiling {machine_statement_timeout_ms} ms is outside 1..120000"
            )
        self.machine_statement_timeout_ms = machine_statement_timeout_ms
        self._engine: AsyncEngine = create_async_engine(
            settings.database_url,
            pool_size=settings.database_pool_size,
            pool_timeout=settings.database_pool_timeout_seconds,
            pool_pre_ping=True,
            connect_args=connect_args(settings),
            future=True,
        )
        if statement_timeout_ms is not None:
            event.listen(self._engine.sync_engine, "before_cursor_execute", self._set_deadline)
        self._session_factory: async_sessionmaker[AsyncSession] = async_sessionmaker(
            bind=self._engine,
            expire_on_commit=False,
        )

    @property
    def engine(self) -> AsyncEngine:
        return self._engine

    @asynccontextmanager
    async def session(self) -> AsyncIterator[AsyncSession]:
        """Yield a session that is rolled back on error and always closed."""
        async with self._session_factory() as session:
            try:
                yield session
            except Exception:
                await session.rollback()
                raise

    @asynccontextmanager
    async def machine_session(self) -> AsyncIterator[AsyncSession]:
        """:meth:`session` for a machine path: every transaction it begins, the first and any
        after a commit, carries :attr:`machine_statement_timeout_ms` instead of the engine's
        request deadline (``SET LOCAL`` ends with the transaction, so a pooled connection
        goes back with the request deadline)."""
        ceiling = f"SET LOCAL statement_timeout = {int(self.machine_statement_timeout_ms)}"
        async with self.session() as session:
            event.listen(session.sync_session, "after_begin", _machine_ceiling(ceiling))
            yield session

    def remaining_ms(self) -> int:
        """What is left of the request budget, in ms; 0 or less once it is spent. Outside a
        request, the whole budget."""
        assert self.statement_timeout_ms is not None
        started = request_started.get()
        if started is None:
            return self.statement_timeout_ms
        spent = int((time.monotonic() - started) * 1000)
        return self.statement_timeout_ms - spent

    def _set_deadline(
        self, conn: Connection, _cursor: Any, statement: Any, params: Any, _ctx: Any, _many: Any
    ) -> None:
        """``before_cursor_execute`` on the request engine: bound the coming statement by what
        is left of the request budget, inside its own transaction. A machine-session
        transaction keeps its ceiling."""
        transaction = conn.get_transaction()
        if transaction is not None and conn.info.get(_MACHINE_TRANSACTION) is transaction:
            return
        status = getattr(
            getattr(conn.connection.driver_connection, "info", None), "transaction_status", None
        )
        if getattr(status, "name", None) == "INERROR":
            # Only a ROLLBACK [TO SAVEPOINT] can run in an aborted transaction; it needs no bound.
            return
        remaining = self.remaining_ms()
        if remaining <= 0:
            # Spent: refuse the statement here, as the 57014 the 503 handler and compare's
            # recovery already answer, rather than letting a sub-millisecond one through.
            raise OperationalError(statement, params, RequestBudgetSpent())
        # A separate client-side cursor: the statement's own may be a server-side one.
        cursor = conn.connection.cursor()
        try:
            cursor.execute(f"SET LOCAL statement_timeout = {remaining}")
        except conn.dialect.loaded_dbapi.Error as error:
            # Raised outside SQLAlchemy's own wrapping: give callers the DBAPIError they catch.
            raise DBAPIError.instance(
                "SET LOCAL statement_timeout", None, error, conn.dialect.loaded_dbapi.Error
            ) from error
        finally:
            cursor.close()

    async def check_connectivity(self) -> ConnectivityResult:
        """Probe the database with ``SELECT 1``.

        Never raises: readiness reporting must be able to describe a failure rather than
        turn it into a 500.
        """
        started = time.perf_counter()
        try:
            async with self._engine.connect() as connection:
                await connection.execute(text("SELECT 1"))
        except SQLAlchemyError as exc:
            return ConnectivityResult(
                ok=False,
                latency_ms=_elapsed_ms(started),
                error=_diagnostic(exc),
            )
        except OSError as exc:  # DNS failure, refused connection, unreachable host
            return ConnectivityResult(
                ok=False,
                latency_ms=_elapsed_ms(started),
                error=f"{type(exc).__name__}: {exc}",
            )
        return ConnectivityResult(ok=True, latency_ms=_elapsed_ms(started))

    async def check_schema_revision(self, expected: str) -> ConnectivityResult:
        """Compare the database's Alembic revision with ``expected``. Never raises."""
        started = time.perf_counter()
        try:
            async with self._engine.connect() as connection:
                found = (
                    (await connection.execute(text("SELECT version_num FROM alembic_version")))
                    .scalars()
                    .all()
                )
        except SQLAlchemyError as exc:
            return ConnectivityResult(
                ok=False, latency_ms=_elapsed_ms(started), error=_diagnostic(exc)
            )
        except OSError as exc:
            return ConnectivityResult(
                ok=False, latency_ms=_elapsed_ms(started), error=f"{type(exc).__name__}: {exc}"
            )
        return revision_result(tuple(found), expected, _elapsed_ms(started))

    async def dispose(self) -> None:
        """Close pooled connections. Called on application shutdown."""
        await self._engine.dispose()


def _machine_ceiling(statement: str) -> Callable[[Any, Any, Connection], None]:
    def run(_session: Any, _transaction: Any, connection: Connection) -> None:
        # Mark first: the ceiling's own SET must not be re-bounded by the request budget.
        connection.info[_MACHINE_TRANSACTION] = connection.get_transaction()
        connection.exec_driver_sql(statement)

    return run


def connect_args(settings: Settings) -> dict[str, object]:
    """The driver's connection options: the connect timeout only. The request deadline is
    never a startup option (the Supabase session pooler does not apply one; OD-18 G-9): it is
    a ``SET LOCAL`` per statement, see :meth:`Database._set_deadline`."""
    return {"connect_timeout": settings.database_connect_timeout_seconds}


def is_statement_timeout(error: BaseException) -> bool:
    """Whether ``error`` is, or was caused by, a statement PostgreSQL cancelled (57014).

    SQLAlchemy wraps the driver's error (``DBAPIError.orig``); code may wrap that again, or
    raise a second error while cleaning up (the original is then ``__context__``). The chain is
    followed both ways, a bounded number of hops.
    """
    pending: list[BaseException] = [error]
    seen: set[int] = set()
    while pending and len(seen) < 16:
        current = pending.pop()
        if id(current) in seen:
            continue
        seen.add(id(current))
        if getattr(current, "sqlstate", None) == QUERY_CANCELED:
            return True
        for linked in (getattr(current, "orig", None), current.__cause__, current.__context__):
            if isinstance(linked, BaseException):
                pending.append(linked)
    return False


def _elapsed_ms(started: float) -> float:
    return round((time.perf_counter() - started) * 1000, 3)


def _diagnostic(exc: SQLAlchemyError) -> str:
    """Reduce a SQLAlchemy error to one actionable line without leaking credentials."""
    cause = exc.__cause__ or exc
    message = str(cause).strip().splitlines()
    first_line = message[0] if message else type(cause).__name__
    diagnostic = f"{type(cause).__name__}: {first_line}"
    if "ProactorEventLoop" in first_line:
        # The driver's own message describes asyncio, not how to start this application.
        diagnostic = f"{diagnostic} {PROACTOR_HINT}"
    return diagnostic


def revision_result(found: tuple[str, ...], expected: str, latency_ms: float) -> ConnectivityResult:
    """Ready only when the database holds exactly the one revision this build expects."""
    if found == (expected,):
        return ConnectivityResult(ok=True, latency_ms=latency_ms)
    shown = ", ".join(sorted(found)) or "none"
    return ConnectivityResult(
        ok=False,
        latency_ms=latency_ms,
        error=f"database schema revision is {shown}; this build expects {expected}",
    )
