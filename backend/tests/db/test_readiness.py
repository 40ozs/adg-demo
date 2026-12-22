"""Readiness against a real, migrated PostgreSQL (B01 C11).

``/health/ready`` needs the server reachable *and* the schema at ``EXPECTED_SCHEMA_REVISION``,
so it runs against this run's migrated test database, never the unmigrated base database.
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app


def test_readiness_endpoint_reports_ready_against_the_migrated_database(
    db_settings: Settings,
) -> None:
    with TestClient(create_app(db_settings)) as client:
        response = client.get("/health/ready")

    body = response.json()
    assert response.status_code == 200, body
    assert body["status"] == "ready"
    postgresql, alembic_head = body["dependencies"]
    assert postgresql == {
        "name": "postgresql",
        "ok": True,
        "latency_ms": postgresql["latency_ms"],
        "error": None,
    }
    assert alembic_head == {
        "name": "alembic_head",
        "ok": True,
        "latency_ms": alembic_head["latency_ms"],
        "error": None,
    }
