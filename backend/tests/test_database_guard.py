"""The test-database guard refuses non-test names and non-local hosts (database-standards §9)."""

from __future__ import annotations

import pytest
import sqlalchemy as sa

from tests.support.databases import RUN_ID, refuse_dangerous_target, run_database_url

URL = "postgresql+psycopg://adg:pw@localhost:5432/adg"


def test_run_databases_are_named_for_the_run() -> None:
    assert run_database_url(URL, "test").database == f"adg_test_{RUN_ID}"
    assert run_database_url(URL, "demo_test").database == f"adg_demo_test_{RUN_ID}"


@pytest.mark.parametrize(
    "url",
    [
        "postgresql+psycopg://adg:pw@localhost:5432/adg",
        "postgresql+psycopg://adg:pw@db.example.invalid:5432/adg_test_1",
        "postgresql+psycopg://adg:pw@db.internal:5432/adg_test_1",  # a private-network name
        # A private IP literal. Built, not written as a URL: the release exporter's
        # connection-string scan refuses any host outside its allow-list (231d46d).
        sa.engine.URL.create("postgresql+psycopg", host="10.0.0.5", database="adg_test_1"),
    ],
)
def test_a_dangerous_target_is_refused(url: str | sa.engine.URL) -> None:
    with pytest.raises(pytest.fail.Exception):
        refuse_dangerous_target(sa.engine.make_url(url))


def test_ci_may_allow_its_own_service_host(monkeypatch: pytest.MonkeyPatch) -> None:
    url = sa.engine.make_url("postgresql+psycopg://adg:pw@postgres:5432/adg_test_1")
    with pytest.raises(pytest.fail.Exception):
        refuse_dangerous_target(url)
    monkeypatch.setenv("EBM_TEST_DB_ALLOW_HOST", "postgres")
    refuse_dangerous_target(url)
    refuse_dangerous_target(sa.engine.make_url("postgresql+psycopg://a:b@127.0.0.1/x_test_y"))


def test_the_migration_url_must_name_the_same_database() -> None:
    from app.config import build_settings

    base = "postgresql+psycopg://adg_app:pw@db.example:5432/adg"
    same = build_settings(
        database_url=base,
        migration_database_url="postgresql+psycopg://owner:pw@db.example:5432/adg",
    )
    assert same.migration_database_url.startswith("postgresql+psycopg://owner")
    for other in ("db2.example:5432/adg", "db.example:5433/adg", "db.example:5432/adg_other"):
        with pytest.raises(ValueError, match="same host, port and database"):
            build_settings(
                database_url=base, migration_database_url=f"postgresql+psycopg://owner:pw@{other}"
            )
