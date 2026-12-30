"""Shared test fixtures.

The API tests never touch a real PostgreSQL instance: they install a stub database on
``app.state`` so that health behavior is tested deterministically. The one test that does
require PostgreSQL is marked ``smoke`` and is opt-in.
"""

from __future__ import annotations

import os
from collections.abc import AsyncIterator, Iterator, Sequence
from contextlib import asynccontextmanager
from typing import Any

import pytest
from httpx import ASGITransport, AsyncClient

from app.config import Settings, build_settings
from app.db import ConnectivityResult
from app.main import create_app
from app.runtime import install_selector_event_loop_policy

# Must run before pytest-asyncio creates the first event loop: the PostgreSQL driver
# cannot use Windows' default ProactorEventLoop. See app.runtime.
install_selector_event_loop_policy()


class StubDatabase:
    """Minimal stand-in for :class:`app.db.Database` used by API tests."""

    def __init__(
        self, result: ConnectivityResult, revision: ConnectivityResult | None = None
    ) -> None:
        self.result = result
        self.revision = revision or ConnectivityResult(ok=True, latency_ms=0.5)
        self.disposed = False

    async def check_connectivity(self) -> ConnectivityResult:
        return self.result

    async def check_schema_revision(self, expected: str) -> ConnectivityResult:
        return self.revision

    async def dispose(self) -> None:
        self.disposed = True


class RecordingSession:
    """Records the statements executed on it; every query answers ``rows``."""

    def __init__(self, rows: Sequence[Any]) -> None:
        self.rows = list(rows)
        self.statements: list[Any] = []
        self.committed = False

    async def execute(self, statement: Any) -> Any:
        self.statements.append(statement)
        rows = self.rows

        class Result:
            def all(self) -> list[Any]:
                return rows

        return Result()

    async def commit(self) -> None:
        self.committed = True


class SessionStubDatabase(StubDatabase):
    """A stub whose sessions record what they execute: enough for the development sign-out
    (B12), which writes one revocation row, without a PostgreSQL."""

    def __init__(self, rows: Sequence[Any] = ()) -> None:
        super().__init__(ConnectivityResult(ok=True, latency_ms=1.0))
        self.rows = rows
        self.sessions: list[RecordingSession] = []

    @asynccontextmanager
    async def session(self) -> AsyncIterator[RecordingSession]:
        active = RecordingSession(self.rows)
        self.sessions.append(active)
        yield active


@pytest.fixture(autouse=True)
def isolated_environment(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Remove ambient ADG_* variables so a developer's shell cannot change test outcomes."""
    for key in [name for name in os.environ if name.startswith("ADG_")]:
        monkeypatch.delenv(key, raising=False)
    yield


@pytest.fixture
def settings() -> Settings:
    return build_settings(
        environment="development",
        log_format="text",
        cors_allow_origins="http://localhost:3000",
    )


@pytest.fixture
def healthy_database() -> StubDatabase:
    return StubDatabase(ConnectivityResult(ok=True, latency_ms=1.5))


@pytest.fixture
def unhealthy_database() -> StubDatabase:
    return StubDatabase(
        ConnectivityResult(
            ok=False,
            latency_ms=12.0,
            error="OperationalError: connection to server at localhost failed",
        )
    )


def build_client(settings: Settings, database: object) -> AsyncClient:
    app = create_app(settings)
    app.state.database = database
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver")


@pytest.fixture
async def healthy_client(
    settings: Settings, healthy_database: StubDatabase
) -> AsyncIterator[AsyncClient]:
    async with build_client(settings, healthy_database) as client:
        yield client


@pytest.fixture
async def unhealthy_client(
    settings: Settings, unhealthy_database: StubDatabase
) -> AsyncIterator[AsyncClient]:
    async with build_client(settings, unhealthy_database) as client:
        yield client
