r"""Pin ``search_path`` on ADG's two PL/pgSQL trigger functions (B01 database-standards §3).

A function that runs with the caller's ``search_path`` resolves every unqualified name
against whatever schemas the session happens to list first. Both functions reference only
``OLD``/``NEW``, ``TG_OP`` and built-ins, so ``pg_catalog, pg_temp`` changes nothing they do
today and stops a later edit from silently binding to an object somebody else created.

## Nothing else changes

``ALTER FUNCTION ... SET`` changes the functions' configuration only: not their bodies, the
triggers, any table or any row. History is not edited (0008 stays as it was), and
``downgrade`` resets exactly what ``upgrade`` set.

Revision ID: 0019_pin_function_search_path
Revises: 0018_risk_evaluation_basis
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0019_pin_function_search_path"
down_revision: str | None = "0018_risk_evaluation_basis"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

FUNCTIONS: tuple[str, ...] = (
    "adg_governance_audit_events_immutable()",
    "adg_review_decisions_append_only()",
)


def upgrade() -> None:
    for function in FUNCTIONS:
        op.execute(f"ALTER FUNCTION {function} SET search_path = pg_catalog, pg_temp")


def downgrade() -> None:
    for function in FUNCTIONS:
        op.execute(f"ALTER FUNCTION {function} RESET search_path")
