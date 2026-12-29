"""Bounded lookups behind the global search box.

Search is the one query in ADG whose input is arbitrary text, so every statement here is
written to be cheap at any estate size:

* **Names match as a substring** (``value ILIKE '%term%'``), like the ``q`` of every list. No
  index serves either form on the name columns (both are one sequential scan), and lane S
  measured the difference at about a quarter more database time. A **UNC path is still matched
  from its start**: it is rooted at a server, and that match is an index range scan on the key.
  Every statement is bounded by the per-category ``LIMIT`` below and the match count stops at
  :data:`MATCH_COUNT_CAP`.
* **Every statement carries a LIMIT**, and the caller is told when it bit. A truncated
  search that claims to be complete is how an auditor concludes a share does not exist.
* **The term is never interpolated.** It is a bound parameter, and the LIKE wildcards
  ``%``, ``_`` and ``\\`` in it are escaped, so a user typing ``%`` searches for a percent
  sign rather than for everything.

Keys are compared case-folded because that is how they are stored (see
``Server.identity_key`` and friends); display columns are matched with ``ILIKE`` because
they preserve the case that was observed.

Every statement runs against the ``current_*`` sources in :mod:`app.models.current`, so a
principal, server, share or directory that a successful authoritative reconciliation proved
gone is not offered as a destination to navigate to. History still holds it; search is a way
into the estate as it is.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Final

from sqlalchemy import ColumnElement, RowMapping, Select, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.listing import (
    SORT_ORDERS,
    Listing,
    ListRequest,
    escape_like,
    order_by,
    rank,
    sort_key,
    text_ci,
)
from app.models.current import (
    current_ntfs_resources,
    current_principals,
    current_servers,
    current_smb_shares,
)

__all__ = [
    "MATCH_COUNT_CAP",
    "MAX_HITS_PER_CATEGORY",
    "SEARCH_LISTINGS",
    "PrincipalHit",
    "ResourceHit",
    "SearchRepository",
    "ServerHit",
    "ShareHit",
    "escape_like",
    "resource_path_predicate",
    "share_match_predicates",
]

#: Per-category ceiling. Ten is a search box, not a report; the categories that deserve a
#: full listing have their own paginated endpoints, which the UI links to.
MAX_HITS_PER_CATEGORY = 10

_LIKE_ESCAPE = "\\"

MATCH_COUNT_CAP = 10_000
"""A category's match count stops here and says so (``lower_bound``): counting every match of
a two-letter term across a large estate would cost a scan to the end."""

_NEVER = "never missing"


def _category(
    category: str, key: Any, key_name: str, name: Any, detail: Any, detail_kind: str, note: str
) -> Listing:
    """The three keys every search category offers: what it is called, what addresses it, and
    one further column (the same names in every category, so one `sort` works for all four)."""
    return Listing(
        id=f"search.{category}",
        route="/api/v1/search",
        key=key,
        key_name=key_name,
        default="name",
        note=note,
        sorts={
            k.name: k
            for k in (
                sort_key("name", name, "text", column="name", missing=_NEVER, nullable=False),
                sort_key(
                    "identifier",
                    key,
                    "text",
                    column=key_name,
                    missing=_NEVER,
                    nullable=False,
                    order="the key that addresses the hit",
                ),
                sort_key(
                    "detail",
                    detail,
                    detail_kind,  # type: ignore[arg-type]
                    column=note,
                    missing="not reported sorts last",
                ),
            )
        },
    )


_P, _V, _H, _R = (
    current_principals.c,
    current_servers.c,
    current_smb_shares.c,
    current_ntfs_resources.c,
)
SEARCH_LISTINGS: Final = {
    "identities": _category(
        "identities",
        _P.principal_key,
        "principal_key",
        text_ci(
            _P.display_name,
            _P.sam_account_name,
            _P.user_principal_name,
            _P.last_known_name,
            _P.sid,
        ),
        rank(_P.principal_kind, SORT_ORDERS["principal_kind"]),
        "int",
        "kind",
    ),
    "servers": _category(
        "servers",
        _V.server_key,
        "server_key",
        text_ci(_V.name),
        text_ci(_V.dns_host_name),
        "text",
        "dns_host_name",
    ),
    "shares": _category(
        "shares",
        _H.share_key,
        "share_key",
        text_ci(_H.name),
        rank(_H.share_type, SORT_ORDERS["share_type"]),
        "int",
        "share_type",
    ),
    "directories": _category(
        "directories",
        _R.resource_key,
        "resource_key",
        text_ci(_R.path),
        text_ci(_R.share_key),
        "text",
        "share_key",
    ),
}


def resource_path_predicate(term: str) -> ColumnElement[bool]:
    """The one spelling of "a directory whose canonical path starts with ``term``".

    Used by ``/search`` (its ``directories`` category) and by ``/directories?q=``, so the two
    can never count different sets. ``resource_key`` is the case-folded canonical UNC path and
    the primary key, so this is an index range scan.
    """
    pattern = f"{escape_like(term.casefold())}%"
    return current_ntfs_resources.c.resource_key.like(pattern, escape=_LIKE_ESCAPE)


def share_match_predicates(
    term: str | None, *, server_key: str | None = None, anywhere: bool = False
) -> list[ColumnElement[bool]]:
    """The one spelling of "shares whose name starts with (or, ``anywhere``, contains) ``term``,
    on one server": used by ``/search`` (its ``shares`` category) and by ``/shares?q=``."""
    clauses: list[ColumnElement[bool]] = []
    if term is not None:
        pattern = f"{'%' if anywhere else ''}{escape_like(term.casefold())}%"
        clauses.append(func.lower(current_smb_shares.c.name).like(pattern, escape=_LIKE_ESCAPE))
    if server_key is not None:
        clauses.append(current_smb_shares.c.server_key == server_key.casefold())
    return clauses


@dataclass(frozen=True, slots=True)
class PrincipalHit:
    principal_key: str
    sid: str
    principal_kind: str
    display_name: str | None
    sam_account_name: str | None
    user_principal_name: str | None
    host_key: str | None
    enabled: bool | None
    is_deleted: bool


@dataclass(frozen=True, slots=True)
class ServerHit:
    server_key: str
    name: str
    dns_host_name: str | None


@dataclass(frozen=True, slots=True)
class ShareHit:
    share_key: str
    server_key: str
    name: str
    share_type: str
    description: str | None


@dataclass(frozen=True, slots=True)
class ResourceHit:
    resource_key: str
    path: str
    server_key: str
    share_key: str
    is_acl_boundary: bool


class SearchRepository:
    """One bounded statement per category."""

    def __init__(
        self,
        session: AsyncSession,
        *,
        limit: int = MAX_HITS_PER_CATEGORY,
        sort: str | None = None,
    ) -> None:
        self._session = session
        self._limit = max(1, min(limit, MAX_HITS_PER_CATEGORY))
        #: Every category sorts by the same key names; a bad one is refused here, before any read.
        self._requests = {
            category: ListRequest.sorted_by(listing, sort)
            for category, listing in SEARCH_LISTINGS.items()
        }
        #: Matches per category, filled only when a category had more than it shows.
        self.counts: dict[str, int] = {}

    async def _page(self, category: str, matching: Select[Any]) -> Sequence[RowMapping]:
        """Sort every match, then keep the first ``limit + 1`` (so "more" is a fact); when there
        were more, count them up to :data:`MATCH_COUNT_CAP`."""
        request = self._requests[category]
        rows: Sequence[RowMapping] = (
            (
                await self._session.execute(
                    matching.order_by(*order_by(request)).limit(self._limit + 1)
                )
            )
            .mappings()
            .all()
        )
        if len(rows) > self._limit:
            capped = matching.order_by(None).limit(MATCH_COUNT_CAP + 1).subquery()
            self.counts[category] = int(
                (await self._session.execute(select(func.count()).select_from(capped))).scalar_one()
            )
        return rows

    @property
    def limit(self) -> int:
        return self._limit

    async def principals_by_sid(self, sid: str) -> tuple[PrincipalHit, ...]:
        """Every principal carrying this SID.

        More than one is normal and not an error: a BUILTIN SID exists separately on every
        computer that reported it, which is exactly why ``principal_key`` scopes it by host.
        """
        statement = select(current_principals).where(current_principals.c.sid == sid)
        return await self._principals(statement)

    async def principals_by_name(self, term: str) -> tuple[PrincipalHit, ...]:
        pattern = f"%{escape_like(term)}%"
        statement = select(current_principals).where(
            or_(
                current_principals.c.display_name.ilike(pattern, escape=_LIKE_ESCAPE),
                current_principals.c.sam_account_name.ilike(pattern, escape=_LIKE_ESCAPE),
                current_principals.c.user_principal_name.ilike(pattern, escape=_LIKE_ESCAPE),
                # A principal nobody could resolve still has the name the ACE carried,
                # and that is frequently the only string an investigator has.
                current_principals.c.last_known_name.ilike(pattern, escape=_LIKE_ESCAPE),
            )
        )
        return await self._principals(statement)

    async def servers_by_name(self, term: str, *, anywhere: bool = False) -> tuple[ServerHit, ...]:
        """Servers whose key or DNS name starts with ``term`` (contains it, with ``anywhere``)."""
        pattern = f"{'%' if anywhere else ''}{escape_like(term.casefold())}%"
        statement = select(
            current_servers.c.server_key,
            current_servers.c.name,
            current_servers.c.dns_host_name,
        ).where(
            or_(
                current_servers.c.server_key.like(pattern, escape=_LIKE_ESCAPE),
                func.lower(current_servers.c.dns_host_name).like(pattern, escape=_LIKE_ESCAPE),
            )
        )
        rows = await self._page("servers", statement)
        return tuple(
            ServerHit(
                server_key=row["server_key"],
                name=row["name"],
                dns_host_name=row["dns_host_name"],
            )
            for row in rows
        )

    async def shares_by_name(
        self, term: str | None, *, server_key: str | None = None, anywhere: bool = False
    ) -> tuple[ShareHit, ...]:
        """Shares whose name starts with ``term`` (contains it, with ``anywhere``), on one server.

        ``server_key`` is applied when the user typed ``\\\\FS01\\Fin``: narrowing to the
        server they named is the difference between one answer and one per file server, and
        the share part of such a path is read from its start. ``anywhere`` is the plain-name
        reading, a substring. ``term`` of ``None`` means "every share on that server", which is
        what somebody who typed a bare ``\\\\FS01`` asked for.
        """
        statement = select(
            current_smb_shares.c.share_key,
            current_smb_shares.c.server_key,
            current_smb_shares.c.name,
            current_smb_shares.c.share_type,
            current_smb_shares.c.description,
        )
        statement = statement.where(
            *share_match_predicates(term, server_key=server_key, anywhere=anywhere)
        )
        rows = await self._page("shares", statement)
        return tuple(
            ShareHit(
                share_key=row["share_key"],
                server_key=row["server_key"],
                name=row["name"],
                share_type=row["share_type"],
                description=row["description"],
            )
            for row in rows
        )

    async def resources_by_path(self, term: str) -> tuple[ResourceHit, ...]:
        """Directories whose canonical path starts with ``term``.

        ``resource_key`` is the case-folded canonical UNC path and is the primary key, so
        this prefix match is an index range scan — the reason search takes paths at all.
        """
        statement = select(
            current_ntfs_resources.c.resource_key,
            current_ntfs_resources.c.path,
            current_ntfs_resources.c.server_key,
            current_ntfs_resources.c.share_key,
            current_ntfs_resources.c.is_acl_boundary,
        ).where(resource_path_predicate(term))
        rows = await self._page("directories", statement)
        return tuple(
            ResourceHit(
                resource_key=row["resource_key"],
                path=row["path"],
                server_key=row["server_key"],
                share_key=row["share_key"],
                is_acl_boundary=bool(row["is_acl_boundary"]),
            )
            for row in rows
        )

    async def _principals(self, statement: Select[tuple[object, ...]]) -> tuple[PrincipalHit, ...]:
        rows = await self._page("identities", statement)
        return tuple(
            PrincipalHit(
                principal_key=row["principal_key"],
                sid=row["sid"],
                principal_kind=row["principal_kind"],
                display_name=row["display_name"],
                sam_account_name=row["sam_account_name"],
                user_principal_name=row["user_principal_name"],
                host_key=row["host_key"],
                enabled=row["enabled"],
                is_deleted=bool(row["is_deleted"]),
            )
            for row in rows
        )
