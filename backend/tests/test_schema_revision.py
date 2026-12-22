"""The revision readiness expects (B01 C11) is the single head of the migration history."""

from __future__ import annotations

from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory

from app.db import EXPECTED_SCHEMA_REVISION

BACKEND = Path(__file__).resolve().parents[1]


def test_the_expected_revision_is_the_single_migration_head() -> None:
    config = Config(str(BACKEND / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND.parent / "database" / "migrations"))
    assert ScriptDirectory.from_config(config).get_heads() == [EXPECTED_SCHEMA_REVISION]


def test_every_revision_id_fits_alembic_version_num() -> None:
    # alembic_version.version_num is varchar(32); a longer id fails every migration on PostgreSQL.
    config = Config(str(BACKEND / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND.parent / "database" / "migrations"))
    revisions = ScriptDirectory.from_config(config).walk_revisions()
    too_long = [s.revision for s in revisions if len(s.revision) > 32]
    assert too_long == []
