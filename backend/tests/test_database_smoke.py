"""Smoke test: the API can actually reach PostgreSQL.

The readiness check against a migrated database is in ``tests/db/test_readiness.py``: since B08
readiness also requires the schema at the expected revision (B01 C11), and only the per-run test
database is guaranteed to be migrated. This probe needs nothing but a reachable server. It is
skipped unless ``ADG_RUN_SMOKE_TESTS=1`` is set, so that the default unit run stays hermetic.

Run it with the stack up:

    docker compose up -d db
    $env:ADG_RUN_SMOKE_TESTS = "1"; .\\scripts\\backend-test.ps1 -Smoke
"""

from __future__ import annotations

import os

import pytest

from app.config import DEV_DATABASE_URL, Settings, build_settings
from app.db import Database

# Read at import time: the autouse environment-isolation fixture clears ADG_* variables
# before each test runs.
SMOKE_ENABLED = os.getenv("ADG_RUN_SMOKE_TESTS") == "1"
SMOKE_DATABASE_URL = os.getenv("ADG_DATABASE_URL", DEV_DATABASE_URL)

pytestmark = [
    pytest.mark.smoke,
    pytest.mark.skipif(
        not SMOKE_ENABLED,
        reason="Set ADG_RUN_SMOKE_TESTS=1 with the development stack running.",
    ),
]


def smoke_settings() -> Settings:
    return build_settings(
        environment="development",
        log_format="text",
        database_url=SMOKE_DATABASE_URL,
    )


async def test_database_connectivity_probe_succeeds() -> None:
    database = Database(smoke_settings())
    try:
        result = await database.check_connectivity()
    finally:
        await database.dispose()

    assert result.ok, f"PostgreSQL unreachable: {result.error}"
    assert result.latency_ms >= 0
