r"""B19 ``CORP\``: the principal-name match behind ``/principals`` and ``/search``.

A substring since B3 (S-R6).

Hermetic: the statements are compiled for PostgreSQL and their LIKE patterns read back, so
this runs without a database. ``tests/db/test_graph_api.py`` and ``test_search_api.py``
hold the same cases against a real PostgreSQL.
"""

from __future__ import annotations

from typing import Any

import pytest
from sqlalchemy.dialects import postgresql

from app.domain import PrincipalKind
from app.domain.search import interpret_query
from app.repositories.membership import _listing_filter
from app.repositories.search import SearchRepository


def like_patterns(clause: Any) -> set[str]:
    params = clause.compile(dialect=postgresql.dialect()).params  # type: ignore[no-untyped-call]
    return {value for value in params.values() if isinstance(value, str) and value.endswith("%")}


class _CapturingSession:
    def __init__(self) -> None:
        self.statements: list[Any] = []

    async def execute(self, statement: Any) -> Any:
        self.statements.append(statement)

        class _Result:
            def mappings(self) -> Any:
                return self

            def all(self) -> list[Any]:
                return []

        return _Result()


@pytest.mark.parametrize(
    ("term", "expected"),
    [
        # A bare domain is matched whole (escaped backslash), never as the empty pattern "%%".
        ("CORP\\", {"%CORP\\\\%"}),
        ("CORP\\\\", {"%CORP\\\\\\\\%"}),
        # A lone backslash once matched every principal.
        ("\\", {"%\\\\%"}),
        # B3 (S-R6): a substring as typed, and also the part after the backslash (ADG stores
        # the account name, not the domain in front of it), as before B3.
        ("GPCORP\\Alice", {"%GPCORP\\\\Alice%", "%Alice%"}),
        ("alice", {"%alice%"}),
        ("50%_off", {"%50\\%\\_off%"}),
    ],
)
def test_principals_name_match_never_matches_everything(term: str, expected: set[str]) -> None:
    patterns = like_patterns(_listing_filter([PrincipalKind.USER], term))

    assert not patterns & {"%", "%%"}
    assert patterns == expected


async def test_search_name_match_is_a_substring_and_keeps_the_domain_literal() -> None:
    session = _CapturingSession()
    query = interpret_query("CORP\\")

    await SearchRepository(session).principals_by_name(query.text)  # type: ignore[arg-type]

    (statement,) = session.statements
    assert like_patterns(statement) == {"%CORP\\\\%"}
