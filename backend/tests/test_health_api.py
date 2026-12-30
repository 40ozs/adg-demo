"""Health and version endpoint behavior."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient
from httpx import AsyncClient

from app import __version__
from app.config import Settings
from app.db import ConnectivityResult, Database, revision_result
from app.main import create_app
from tests.conftest import StubDatabase, build_client


async def test_liveness_reports_alive_without_touching_dependencies(
    healthy_client: AsyncClient,
) -> None:
    response = await healthy_client.get("/health/live")

    assert response.status_code == 200
    assert response.json() == {"status": "alive"}


async def test_liveness_succeeds_even_when_the_database_is_down(
    unhealthy_client: AsyncClient,
) -> None:
    response = await unhealthy_client.get("/health/live")

    assert response.status_code == 200


async def test_readiness_reports_ready_when_postgresql_answers(
    healthy_client: AsyncClient,
) -> None:
    response = await healthy_client.get("/health/ready")
    body = response.json()

    assert response.status_code == 200
    assert body["status"] == "ready"
    assert body["dependencies"] == [
        {"name": "postgresql", "ok": True, "latency_ms": 1.5},
        {"name": "alembic_head", "ok": True, "latency_ms": 0.5},
    ]


async def test_readiness_returns_503_and_says_only_that_a_dependency_is_down(
    unhealthy_client: AsyncClient,
) -> None:
    response = await unhealthy_client.get("/health/ready")
    body = response.json()

    assert response.status_code == 503
    assert body["status"] == "not_ready"
    assert body["dependencies"][0] == {"name": "postgresql", "ok": False, "latency_ms": 12.0}
    assert "connection to server" not in response.text


async def test_readiness_is_503_when_the_schema_is_not_at_the_expected_revision(
    settings: Settings,
) -> None:
    # B01 C11: ready means the database answers AND holds the revision this build expects.
    stale = ConnectivityResult(
        ok=False, latency_ms=0.7, error="database schema revision is 0018_x; this build expects y"
    )
    database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.5), revision=stale)
    async with build_client(settings, database) as client:
        response = await client.get("/health/ready")
    body = response.json()

    assert response.status_code == 503
    assert body["status"] == "not_ready"
    assert body["dependencies"][0]["ok"] is True
    assert body["dependencies"][1] == {"name": "alembic_head", "ok": False, "latency_ms": 0.7}
    # The readiness body is the C11 body, not the C5 error envelope (carve-out (a)).
    assert "error" not in body
    assert "0018_x" not in json.dumps(body)


async def test_readiness_does_not_probe_the_revision_when_postgresql_is_down(
    unhealthy_client: AsyncClient,
) -> None:
    body = (await unhealthy_client.get("/health/ready")).json()

    assert body["dependencies"][1]["name"] == "alembic_head"
    assert body["dependencies"][1]["ok"] is False


def test_revision_result_requires_exactly_the_expected_single_head() -> None:
    assert revision_result(("a",), "a", 1.0).ok
    assert not revision_result(("b",), "a", 1.0).ok
    assert not revision_result((), "a", 1.0).ok
    assert not revision_result(("a", "b"), "a", 1.0).ok


async def test_version_endpoint_reports_name_version_and_environment(
    healthy_client: AsyncClient,
) -> None:
    response = await healthy_client.get("/version")

    assert response.status_code == 200
    assert response.json() == {
        "name": "ADG",
        "version": __version__,
        "environment": "development",
        "runtime_mode": "production",
    }


async def test_every_response_carries_a_request_id(healthy_client: AsyncClient) -> None:
    response = await healthy_client.get("/health/live")

    assert response.headers["X-Request-ID"]


async def test_supplied_request_id_is_echoed_back(healthy_client: AsyncClient) -> None:
    response = await healthy_client.get("/health/live", headers={"X-Request-ID": "abc123"})

    assert response.headers["X-Request-ID"] == "abc123"


def test_lifespan_builds_and_disposes_the_database(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The engine is lazy. Since B12 the one startup query is the development-auth revocation
    # load; it is replaced here (tests/auth/test_revocations.py covers it), so this test
    # neither waits for a connect timeout nor depends on a database.
    loaded: list[object] = []

    async def record_load(database: object, revocations: object) -> None:
        loaded.append(database)

    monkeypatch.setattr("app.main.load_revocations", record_load)
    app = create_app(settings)

    with TestClient(app) as client:
        assert isinstance(app.state.database, Database)
        assert loaded == [app.state.database]  # development auth: loaded before any request
        assert client.get("/health/live").status_code == 200


CANARY = "canary-p4ssw0rd"
DSN = f"postgresql+psycopg://adg:{CANARY}@db.internal:5432/adg"


@pytest.mark.parametrize("log_format", ["json", "text"])
@pytest.mark.parametrize("kind", ["postgresql", "alembic_head"])
async def test_a_failure_reaches_the_log_with_its_detail_and_no_secret_and_never_the_caller(
    settings: Settings, capsys: pytest.CaptureFixture[str], kind: str, log_format: str
) -> None:
    down = ConnectivityResult(
        ok=False, latency_ms=2.0, error=f"OperationalError: could not connect to {DSN}"
    )
    up = ConnectivityResult(ok=True, latency_ms=1.0)
    database = StubDatabase(down) if kind == "postgresql" else StubDatabase(up, revision=down)
    settings = settings.model_copy(update={"log_format": log_format})
    async with build_client(settings, database) as client:
        response = await client.get("/health/ready")

    assert response.status_code == 503
    for hidden in (CANARY, "db.internal", "OperationalError", "postgresql+psycopg", "5432"):
        assert hidden not in response.text
    assert set(response.json()) == {"status", "runtime_mode", "data_source", "dependencies"}
    logged = capsys.readouterr().out
    assert "health.ready" in logged and "OperationalError" in logged and "db.internal" in logged
    assert CANARY not in logged


@pytest.mark.parametrize("log_format", ["json", "text"])
async def test_a_password_with_an_at_sign_does_not_reach_the_log_in_part(
    settings: Settings, capsys: pytest.CaptureFixture[str], log_format: str
) -> None:
    # Reported by a driver that split postgresql+psycopg://adg:S3@cret@host/db at the first "@".
    down = ConnectivityResult(
        ok=False,
        latency_ms=1.0,
        error="OperationalError: failed to resolve host 'cret@127.0.0.1': Name not known",
    )
    settings = settings.model_copy(update={"log_format": log_format})
    async with build_client(settings, StubDatabase(down)) as client:
        response = await client.get("/health/ready")

    assert "127.0.0.1" not in response.text
    logged = capsys.readouterr().out
    assert "127.0.0.1" in logged  # the real host stays, for the operator
    assert "cret" not in logged


async def test_readiness_and_liveness_carry_no_version(healthy_client: AsyncClient) -> None:
    for path in ("/health/live", "/health/ready"):
        assert __version__ not in (await healthy_client.get(path)).text
