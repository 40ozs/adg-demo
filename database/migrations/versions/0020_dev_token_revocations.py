r"""Revoked development sign-in tokens (B12, coordinator exception E24).

``POST /auth/dev/logout`` ends a development token before it expires. The API keeps the
revoked ``jti`` values in memory and writes each one here, so a restart (a deploy, or the
free-tier sleep of the hosted demo) reloads them rather than accepting a signed-out token
again. A row is useless once its token has expired, and is deleted then.

## Nothing else changes

One table added, empty on every existing database. No existing column, constraint, index
or row is touched, and the previous build never reads it, so it keeps serving on the migrated
schema (it reports not ready, as every build does when the schema is ahead of it). The
development tokens that build issued carry no ``jti`` and are refused by this build: signing
in again is the upgrade step. ``downgrade`` drops only what ``upgrade`` created.

Revision ID: 0020_dev_token_revocations
Revises: 0019_pin_function_search_path
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0020_dev_token_revocations"
down_revision: str | None = "0019_pin_function_search_path"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "development_token_revocations",
        sa.Column("jti", sa.String(length=64), primary_key=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=False),
        comment=(
            "Development sign-in tokens ended by POST /auth/dev/logout before they expired. The "
            "API loads the unexpired rows at startup, so a signed-out token stays refused across "
            "a restart. Development authentication only; OIDC tokens are never written here. See "
            "docs/ebm/B12-sessions.md."
        ),
    )
    op.create_index(
        "ix_development_token_revocations_expires_at",
        "development_token_revocations",
        ["expires_at"],
    )


def downgrade() -> None:
    op.drop_index(
        "ix_development_token_revocations_expires_at", table_name="development_token_revocations"
    )
    op.drop_table("development_token_revocations")
