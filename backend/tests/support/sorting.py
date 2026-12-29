"""The generic qualification of a sortable list (D-ADG-1), shared by every list's case.

A :class:`Case` names a list's URL, how to seed it and, for **every declared key**, how to read
that key's value off a returned item *independently of the SQL* (an enumeration's order is
written out literally in the case, not read from the application). The harness then checks, in
both directions:

* the server's order equals the independent order: present values by (value, record key) in the
  direction, missing values last in both directions, ordered by record key in the direction;
* a walk by ``next_cursor`` at a small page size yields exactly that order, every row once;
* ``total`` and ``total_kind`` agree with the rows.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.listing import Declared

Seed = Callable[[AsyncSession], Awaitable[None]]
Reader = Callable[[dict[str, Any]], Any]


@dataclass(frozen=True)
class Case:
    listing: Declared
    url: str
    seed: Seed
    #: The response's list of rows.
    rows: Callable[[dict[str, Any]], list[dict[str, Any]]]
    #: The record key of a row, as the cursor carries it.
    ident: Callable[[dict[str, Any]], str]
    #: One reader per declared key; ``None`` is a missing value.
    values: Mapping[str, Reader]
    params: Mapping[str, Any] = field(default_factory=dict)
    #: The independent text order. Cases seed values whose order is collation-neutral.
    walk_limit: int = 3
    #: Filters that change the digest: a cursor replayed with one of them is refused.
    other_filters: tuple[tuple[str, str], ...] = ()
    #: Whether some key of this list has a missing value in the seed (checked, not assumed).
    expects_missing: bool = True
    #: The response's ``ebm.page/1`` block (an embedded list reports it beside its own name).
    page: Callable[[dict[str, Any]], dict[str, Any]] = lambda body: body["page"]
    #: Tells apart several cases over one listing (users and groups share ``/principals``).
    label: str = ""
    #: The keys the route offers when it answers from several lists (the union), else its own.
    allowed: tuple[str, ...] | None = None
    #: False when omitting ``sort`` selects another list of the route (an engine-ordered list
    #: is only reached by naming one of its keys).
    default_reachable: bool = True

    @property
    def id(self) -> str:
        return f"{self.listing.id}:{self.label}" if self.label else self.listing.id


def expected_order(case: Case, rows: list[dict[str, Any]], token: str) -> list[str]:
    """The independent order of ``rows`` under ``token``."""
    descending = token.startswith("-")
    read = case.values[token.lstrip("-")]
    present = [(read(row), case.ident(row)) for row in rows if read(row) is not None]
    missing = sorted((case.ident(row) for row in rows if read(row) is None), reverse=descending)
    present.sort(reverse=descending)
    return [ident for _, ident in present] + missing


async def fetch(
    client: AsyncClient, case: Case, token: str | None, *, limit: int, cursor: str | None = None
) -> dict[str, Any]:
    params: dict[str, Any] = {**case.params, "limit": limit}
    if token is not None:
        params["sort"] = token
    if cursor is not None:
        params["cursor"] = cursor
    response = await client.get(case.url, params=params)
    assert response.status_code == 200, (case.id, token, response.status_code, response.text)
    body: dict[str, Any] = response.json()
    return body


async def walk(client: AsyncClient, case: Case, token: str | None, *, limit: int) -> list[str]:
    """Every record key, in the order a client following ``next_cursor`` receives them."""
    seen: list[str] = []
    cursor: str | None = None
    for _ in range(1000):
        body = await fetch(client, case, token, limit=limit, cursor=cursor)
        seen += [case.ident(row) for row in case.rows(body)]
        page = case.page(body)
        cursor = page["next_cursor"]
        if cursor is None:
            assert page["has_more"] is False
            return seen
        assert page["has_more"] is True
    raise AssertionError("a walk did not end")
