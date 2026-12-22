"""Per-run test databases and the dangerous-target guard (B01 database-standards §9).

Every PostgreSQL test database is named for this run (``<dev database>_test_<run>``,
``..._demo_test_<run>``, ...), created fresh, migrated through Alembic and dropped when its
fixture ends, so no run reuses or leaves behind another run's database. Before anything is
created, migrated or dropped, :func:`refuse_dangerous_target` refuses a URL that is not a
test database on a local server.
"""

from __future__ import annotations

import os
import uuid
from typing import Final

import pytest
import sqlalchemy as sa

#: One suffix per pytest process, shared by every database this run creates.
RUN_ID: Final = uuid.uuid4().hex[:8]
LOCAL_HOSTS: Final = frozenset({"localhost", "127.0.0.1", "::1"})
#: CI may name its own service container's host here (database-standards §9 (b)).
ALLOW_HOST_VARIABLE: Final = "EBM_TEST_DB_ALLOW_HOST"


def run_database_url(base_url: str, kind: str) -> sa.engine.URL:
    """``base_url`` with its database renamed ``<name>_<kind>_<run id>``."""
    url = sa.engine.make_url(base_url)
    return url.set(database=f"{url.database}_{kind}_{RUN_ID}")


def refuse_dangerous_target(url: sa.engine.URL) -> None:
    """Fail the run unless ``url`` is a ``*_test*`` database on a local (or allowed) host.

    A database carrying a deployment marker is refused by construction: the fixtures only
    ever create, migrate and drop the run-unique names above, which no deployment uses.
    """
    host = url.host or ""
    allowed = os.environ.get(ALLOW_HOST_VARIABLE, "")
    if host and host not in LOCAL_HOSTS and host != allowed:
        pytest.fail(
            f"Refusing test database host {host!r}: tests only touch a local PostgreSQL. Set "
            f"{ALLOW_HOST_VARIABLE}={host} if this is CI's own service container."
        )
    if "_test" not in (url.database or ""):
        pytest.fail(f"Refusing database {url.database!r}: a test database name contains '_test'.")


def create_database(url: sa.engine.URL, *, replace: bool = False) -> None:
    refuse_dangerous_target(url)
    admin = sa.create_engine(
        url.set(database="postgres").render_as_string(hide_password=False),
        isolation_level="AUTOCOMMIT",
    )
    try:
        with admin.connect() as connection:
            if replace:
                connection.execute(
                    sa.text(f'DROP DATABASE IF EXISTS "{url.database}" WITH (FORCE)')
                )
            connection.execute(sa.text(f'CREATE DATABASE "{url.database}"'))
    finally:
        admin.dispose()


def drop_database(url: sa.engine.URL) -> None:
    refuse_dangerous_target(url)
    admin = sa.create_engine(
        url.set(database="postgres").render_as_string(hide_password=False),
        isolation_level="AUTOCOMMIT",
    )
    try:
        with admin.connect() as connection:
            connection.execute(sa.text(f'DROP DATABASE IF EXISTS "{url.database}" WITH (FORCE)'))
    finally:
        admin.dispose()
