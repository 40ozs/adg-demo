"""B01 database standards ADG claims after B08: pinned function search_path, the opt-in
application role (database/roles/adg-app-role.sql) and per-run test databases."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain import DecisionKind
from tests.db.test_governance_workflow import (  # noqa: F401 - estate is a fixture
    ALICE_REVIEWER,
    a_running_campaign,
    estate,
    service,
)
from tests.support.databases import RUN_ID

ROLE_SCRIPT = Path(__file__).resolve().parents[3] / "database" / "roles" / "adg-app-role.sql"
APP_ROLE = "adg_app"
APP_PASSWORD = "b08_test_only_app_password"


def test_every_plpgsql_function_pins_its_search_path(migrated_database: str) -> None:
    engine = sa.create_engine(migrated_database)
    try:
        with engine.connect() as connection:
            unpinned = connection.execute(
                sa.text(
                    "SELECT p.proname FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang "
                    "JOIN pg_namespace n ON n.oid = p.pronamespace "
                    "WHERE l.lanname = 'plpgsql' AND n.nspname = 'public' AND NOT EXISTS "
                    "(SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c "
                    "WHERE c LIKE 'search_path=%')"
                )
            ).scalars()
            assert list(unpinned) == []
    finally:
        engine.dispose()


def test_this_run_uses_its_own_test_database(migrated_database: str) -> None:
    assert str(sa.engine.make_url(migrated_database).database).endswith(f"_test_{RUN_ID}")


@pytest.fixture
def app_role_url(migrated_database: str) -> Iterator[str]:
    owner = sa.create_engine(migrated_database, isolation_level="AUTOCOMMIT")
    with owner.connect() as connection:
        if connection.execute(
            sa.text("SELECT 1 FROM pg_roles WHERE rolname = :role"), {"role": APP_ROLE}
        ).first():
            owner.dispose()
            pytest.skip(f"role {APP_ROLE} already exists on this server; not touching it")
        # The driver's own connection runs the file as psql would: several statements, no
        # parameter interpolation of its '%' characters.
        raw = connection.connection.driver_connection
        assert raw is not None
        raw.execute(ROLE_SCRIPT.read_text(encoding="utf-8"))
        raw.execute(ROLE_SCRIPT.read_text(encoding="utf-8"))  # idempotent
        connection.exec_driver_sql(f"ALTER ROLE {APP_ROLE} LOGIN PASSWORD '{APP_PASSWORD}'")
    url = sa.engine.make_url(migrated_database).set(username=APP_ROLE, password=APP_PASSWORD)
    try:
        yield url.render_as_string(hide_password=False)
    finally:
        with owner.connect() as connection:
            connection.exec_driver_sql(f"DROP OWNED BY {APP_ROLE}")
            connection.exec_driver_sql(f"DROP ROLE {APP_ROLE}")
        owner.dispose()


def _refused(connection: sa.Connection, statement: str) -> bool:
    try:
        with connection.begin_nested():
            connection.exec_driver_sql(statement)
    except sa.exc.ProgrammingError as error:
        return "permission denied" in str(error) or "must be owner" in str(error)
    return False


def test_the_application_role_holds_dml_but_no_ddl_truncate_or_audit_delete(
    app_role_url: str,
) -> None:
    engine = sa.create_engine(app_role_url)
    try:
        with engine.connect() as connection, connection.begin():
            connection.exec_driver_sql("SELECT count(*) FROM governance_audit_events")
            connection.exec_driver_sql("SELECT version_num FROM alembic_version")
            assert _refused(connection, "CREATE TABLE b08_probe (id int)")
            assert _refused(connection, "DROP TABLE servers")
            assert _refused(connection, "TRUNCATE servers")
            assert _refused(connection, "DELETE FROM governance_audit_events")
            assert _refused(connection, "DELETE FROM review_decisions")
            assert _refused(connection, "UPDATE alembic_version SET version_num = version_num")
            connection.exec_driver_sql("DELETE FROM servers WHERE false")  # ordinary DML stays
    finally:
        engine.dispose()


def _raises(connection: sa.Connection, statement: str, params: dict[str, object]) -> str:
    """The database error text for ``statement``, or "" when it ran."""
    try:
        with connection.begin_nested():
            connection.execute(sa.text(statement), params)
    except sa.exc.DBAPIError as error:
        return str(error.orig)
    return ""


@pytest.mark.usefixtures("estate")
async def test_the_application_role_cannot_edit_or_delete_append_only_rows(
    app_role_url: str, session: AsyncSession
) -> None:
    """Coordinator decision E21: the app role keeps UPDATE on governance_audit_events and
    review_decisions only because PostgreSQL requires it for the chain-head SELECT ... FOR
    UPDATE (database-standards §4). The control is the immutability trigger, so an UPDATE by
    the app role is refused by it, and DELETE is refused by the missing grant."""
    campaign_id = await a_running_campaign(session)
    item = (await service(session).list_items(campaign_id)).items[0]
    decision = await service(session).decide(
        ALICE_REVIEWER, item.item_id, decision=DecisionKind.CERTIFY
    )
    await session.commit()
    ids: dict[str, object] = {"id": decision.decision_id}

    engine = sa.create_engine(app_role_url)
    try:
        with engine.connect() as connection, connection.begin():
            assert connection.execute(
                sa.text("SELECT count(*) FROM governance_audit_events")
            ).scalar()
            edit_event = _raises(
                connection, "UPDATE governance_audit_events SET actor_subject = 'mallory'", {}
            )
            assert "append-only" in edit_event
            delete_event = _raises(connection, "DELETE FROM governance_audit_events", {})
            assert "permission denied" in delete_event
            edit_decision = _raises(
                connection,
                "UPDATE review_decisions SET rationale = 'edited' WHERE decision_id = :id",
                ids,
            )
            assert "may not be edited" in edit_decision
            delete_decision = _raises(
                connection, "DELETE FROM review_decisions WHERE decision_id = :id", ids
            )
            assert "permission denied" in delete_decision
            # The UPDATE grant is real: an update of the supersession columns passes the
            # permission check and is judged by the trigger (here: no un-superseding).
            touch = _raises(
                connection,
                "UPDATE review_decisions SET superseded_at = NULL WHERE decision_id = :id",
                ids,
            )
            assert "permission denied" not in touch and "un-superseded" in touch
    finally:
        engine.dispose()
