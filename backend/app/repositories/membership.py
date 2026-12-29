"""Reading principals and membership edges out of PostgreSQL.

This is the only place in the query path that knows SQL exists. It implements
:class:`app.domain.AdjacencyProvider`, so the traversal in :mod:`app.domain.graph` sees
nothing but "give me the edges touching these keys" — which is why the graph algorithms are
testable against a dictionary and why the number of database round trips is a property of
the traversal (one per level) rather than of the data (one per node).

Two bounds live here rather than in the caller:

* **Key chunking.** A breadth-first frontier can be tens of thousands of nodes wide. Keys
  are sent as a single array parameter per chunk, not as an expanded ``IN`` list, so one
  wide level stays one query rather than one 50,000-placeholder statement.
* **A row ceiling.** ``edge_fetch_limit`` caps how many edge rows one traversal may pull.
  Without it a single group with a million members would materialize a million rows before
  the traversal got the chance to say "truncated". Callers set it to the traversal's
  ``max_edges`` **plus one**: a traversal can only declare itself truncated when it is
  offered the edge that exceeds its budget, so the repository has to be willing to read one
  row more than the traversal will keep. See :data:`EDGE_FETCH_CEILING`.

Every read here runs against :data:`app.models.current.current_principals` and
:data:`~app.models.current.current_membership_edges` rather than the base tables, so an edge
a successful authoritative reconciliation proved gone is not in the graph, not in the token
built from it, and not in the access answer -- while its row and its whole timeline stay
stored for the point-in-time reader. See ``docs/architecture/current-state-presence.md``.
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final, Generic, TypeAlias, TypeVar
from uuid import UUID

from sqlalchemy import RowMapping, Select, Text, and_, any_, bindparam, func, or_, select
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from app.domain import (
    MAX_EDGES_CEILING,
    Direction,
    GraphEdge,
    MembershipEdgeKind,
    PrincipalKind,
    Sid,
)
from app.listing import (
    SORT_ORDERS,
    Listing,
    ListRequest,
    fetch_page,
    numeric_sid,
    rank,
    sort_key,
    substring,
    text_ci,
)
from app.models.current import current_membership_edges, current_principals
from app.models.schema import principal_aliases

__all__ = [
    "EDGE_FETCH_CEILING",
    "GROUP_MEMBERS",
    "PRINCIPALS",
    "PRINCIPAL_GROUPS",
    "AliasRecord",
    "DirectEdgeRecord",
    "ListedPrincipal",
    "MembershipRepository",
    "Page",
    "PrincipalRecord",
    "PrincipalResolution",
    "RowLike",
    "graph_edge",
    "principal_label",
    "principal_record",
]

#: A database row, or a mapping shaped like one. The record constructors below are fed from
#: two places — a live ``SELECT``, and a version's stored state rebuilt by
#: :func:`app.history.repository.as_row` — and both must produce the same record.
RowLike: TypeAlias = "RowMapping | Mapping[str, Any]"

KEY_CHUNK: Final = 5_000
"""Keys per adjacency query. One array parameter, not one placeholder per key."""

EDGE_FETCH_CEILING: Final = MAX_EDGES_CEILING + 1
"""One row above the largest edge budget a traversal can hold.

Callers pair the repository with a traversal by passing ``max_edges + 1``, because a
traversal can only report ``max_edges`` truncation when it is *offered* the edge that
exceeds its budget. Clamping that pairing back to ``MAX_EDGES_CEILING`` would take the
probe row away at exactly the largest budget, and the traversal would then report a
repository-truncated answer as complete. The extra row is never kept — it exists only so
the cut-off can be seen.
"""

MAX_PAGE_SIZE: Final = 500
DEFAULT_PAGE_SIZE: Final = 100

ItemT = TypeVar("ItemT")


@dataclass(frozen=True, slots=True)
class Page(Generic[ItemT]):
    """One page of results plus the cursor that continues it.

    ``next_key`` is the sort key of the last item, which is what keyset pagination resumes
    from. Keyset rather than offset because the member list of a large group changes while
    it is being paged, and an offset would silently skip or repeat rows across pages — in an
    audit tool, a skipped member is a missed finding.
    """

    items: tuple[ItemT, ...]
    has_more: bool
    next_key: str | None


@dataclass(frozen=True, slots=True)
class PrincipalRecord:
    """A stored principal, with the provenance that justifies it."""

    principal_key: str
    sid: str
    principal_kind: PrincipalKind
    host_key: str | None
    domain_sid: str | None
    display_name: str | None
    sam_account_name: str | None
    user_principal_name: str | None
    distinguished_name: str | None
    group_scope: str | None
    group_type: str | None
    enabled: bool | None
    is_deleted: bool
    unresolved_reason: str | None
    last_known_name: str | None
    first_observed_at: dt.datetime
    first_observed_run_id: UUID
    last_observed_at: dt.datetime
    last_observed_run_id: UUID

    @property
    def is_group(self) -> bool:
        """Whether this principal can contain members.

        Only groups can, so only groups are worth expanding. A principal ADG has never
        described is *not* covered by this property — see
        :attr:`app.services.graph.ResolvedNode.is_group`, which answers ``None`` for an
        unknown kind rather than "not a group".
        """
        return self.principal_kind in (PrincipalKind.DOMAIN_GROUP, PrincipalKind.LOCAL_GROUP)


@dataclass(frozen=True, slots=True)
class PrincipalResolution:
    """The outcome of looking a principal up by SID or key.

    ``candidates`` is non-empty only when a bare SID matched more than one stored principal,
    which happens for BUILTIN SIDs: ``S-1-5-32-544`` names a different group on every
    computer. Returning the candidates rather than picking one is the whole point — guessing
    would attribute one server's local administrators to another's.
    """

    record: PrincipalRecord | None
    candidates: tuple[PrincipalRecord, ...] = ()

    @property
    def is_ambiguous(self) -> bool:
        return self.record is None and len(self.candidates) > 1

    @property
    def found(self) -> bool:
        return self.record is not None


@dataclass(frozen=True, slots=True)
class AliasRecord:
    """One name ever observed for a principal, and the window it was seen in.

    A name that stopped being observed is not deleted: "this SID used to be called
    svc-backup" is often the most useful thing an investigator can be told.
    """

    alias_kind: str
    value: str
    first_observed_at: dt.datetime
    last_observed_at: dt.datetime


@dataclass(frozen=True, slots=True)
class DirectEdgeRecord:
    """One direct membership, with the principal at the far end when it is known."""

    edge: GraphEdge
    counterpart_key: str
    counterpart: PrincipalRecord | None
    first_observed_at: dt.datetime
    last_observed_at: dt.datetime
    last_observed_run_id: UUID


@dataclass(frozen=True, slots=True)
class ListedPrincipal:
    """One row of a principal directory, with its direct degree on both sides."""

    record: PrincipalRecord
    direct_member_count: int
    direct_group_count: int


_EDGE_COLUMNS = (
    current_membership_edges.c.edge_key,
    current_membership_edges.c.group_key,
    current_membership_edges.c.member_key,
    current_membership_edges.c.edge_kind,
    current_membership_edges.c.host_key,
    current_membership_edges.c.member_kind,
    current_membership_edges.c.is_foreign_security_principal,
)


_P = current_principals.c
_E = current_membership_edges.c
_NEVER = "never missing (NOT NULL)"

#: Direct degree (never a traversal: an effective count would be a bounded graph walk per row).
#: The page shows it as a correlated count over the indexed edge columns, which is evaluated
#: for the rows of the page only. Sorting by it cannot do that: the order needs the count of
#: every candidate row, and one correlated probe per row (80,000 of them) took 3 to 8 s. The
#: sort therefore reads one grouped pass over the current edges, joined to the principals
#: (see :func:`_with_degree_join`); a principal on no edge has no group row, hence ``coalesce``.
_DIRECT_MEMBERS = (
    select(func.count())
    .select_from(current_membership_edges)
    .where(_E.group_key == _P.principal_key)
    .scalar_subquery()
)
_DIRECT_GROUPS = (
    select(func.count())
    .select_from(current_membership_edges)
    .where(_E.member_key == _P.principal_key)
    .scalar_subquery()
)


_MEMBER_DEGREE = (
    select(_E.group_key.label("principal_key"), func.count().label("degree"))
    .group_by(_E.group_key)
    .subquery("member_degree")
)
_GROUP_DEGREE = (
    select(_E.member_key.label("principal_key"), func.count().label("degree"))
    .group_by(_E.member_key)
    .subquery("group_degree")
)
_SORT_MEMBERS = func.coalesce(_MEMBER_DEGREE.c.degree, 0)
_SORT_GROUPS = func.coalesce(_GROUP_DEGREE.c.degree, 0)
#: The sort keys that need the grouped pass, and the derived table each one reads.
_DEGREE_JOINS: Final = {
    "direct_member_count": _MEMBER_DEGREE,
    "direct_group_count": _GROUP_DEGREE,
}


def _with_degree_join(base: Select[Any], sort_name: str) -> Select[Any]:
    """``base`` with the grouped degree the sort key reads, when the request sorts by one."""
    degree = _DEGREE_JOINS.get(sort_name)
    if degree is None:
        return base
    return base.outerjoin_from(
        current_principals, degree, degree.c.principal_key == _P.principal_key
    )


def principal_label(sid: ColumnElement[Any]) -> ColumnElement[Any]:
    """The name a principal is shown under: display, account, UPN, last known, then the SID."""
    return text_ci(
        _P.display_name, _P.sam_account_name, _P.user_principal_name, _P.last_known_name, sid
    )


PRINCIPALS: Final = Listing(
    id="identity.principals",
    route="/api/v1/principals",
    key=_P.principal_key,
    key_name="principal_key",
    default="principal_key",
    sorts={
        k.name: k
        for k in (
            sort_key(
                "principal_key",
                _P.principal_key,
                "text",
                column="principal_key",
                missing=_NEVER,
                nullable=False,
            ),
            sort_key(
                "name",
                principal_label(_P.sid),
                "text",
                column="display_name, sam_account_name, user_principal_name, last_known_name, sid",
                missing=_NEVER + " (the SID is the last resort)",
                nullable=False,
                sql="lower(coalesce(display_name, sam_account_name, upn, last_known_name, sid))",
            ),
            sort_key(
                "sam_account_name",
                text_ci(_P.sam_account_name),
                "text",
                column="sam_account_name",
                missing="no account name sorts last",
            ),
            sort_key(
                "user_principal_name",
                text_ci(_P.user_principal_name),
                "text",
                column="user_principal_name",
                missing="no UPN sorts last",
            ),
            sort_key(
                "sid",
                numeric_sid(_P.sid),
                "array",
                column="sid",
                missing="text that is not a well-formed SID sorts last",
                order="numeric sub-authorities (S-1-5-21-...-512 before -1104)",
                sql="CAST(array_remove(string_to_array(sid,'-'),'S') AS bigint[])",
            ),
            sort_key(
                "enabled",
                _P.enabled,
                "bool",
                column="enabled",
                missing="not established (null) sorts last",
                order="false, true",
            ),
            sort_key(
                "direct_group_count",
                _SORT_GROUPS,
                "int",
                column="(count of edges where member_key = principal_key)",
                sql="coalesce(group_degree.degree, 0)  -- edges grouped by member_key",
                missing=_NEVER,
                nullable=False,
            ),
            sort_key(
                "direct_member_count",
                _SORT_MEMBERS,
                "int",
                column="(count of edges where group_key = principal_key)",
                sql="coalesce(member_degree.degree, 0)  -- edges grouped by group_key",
                missing=_NEVER,
                nullable=False,
            ),
            sort_key(
                "kind",
                rank(_P.principal_kind, SORT_ORDERS["principal_kind"]),
                "int",
                column="principal_kind",
                missing=_NEVER,
                order=", ".join(SORT_ORDERS["principal_kind"])
                + " (a label order, not a privilege order)",
            ),
            sort_key(
                "group_scope",
                rank(_P.group_scope, SORT_ORDERS["group_scope"]),
                "int",
                column="group_scope",
                missing="not a group (null) sorts last",
                order=", ".join(SORT_ORDERS["group_scope"]),
            ),
        )
    },
)


def _direct_listing(
    id_: str, route: str, counterpart: ColumnElement[Any], counterpart_sid: ColumnElement[Any]
) -> Listing:
    """A direct-membership list: edges of one principal, keyed by edge, sorted by the other end."""
    sid = counterpart_sid
    return Listing(
        id=id_,
        route=route,
        key=_E.edge_key,
        key_name="edge_key",
        default="counterpart_key",
        sorts={
            k.name: k
            for k in (
                sort_key(
                    "counterpart_key",
                    counterpart,
                    "text",
                    column="counterpart key",
                    missing=_NEVER,
                    nullable=False,
                ),
                sort_key(
                    "principal",
                    principal_label(sid),
                    "text",
                    column="the other end's display name, account name, UPN, last known name, SID",
                    missing=_NEVER + " (an undescribed principal sorts by its SID)",
                    nullable=False,
                ),
                sort_key(
                    "edge_kind",
                    rank(_E.edge_kind, SORT_ORDERS["edge_kind"]),
                    "int",
                    column="edge_kind",
                    missing=_NEVER,
                    nullable=False,
                    order=", ".join(SORT_ORDERS["edge_kind"]),
                ),
                sort_key(
                    "first_observed_at",
                    _E.first_observed_at,
                    "timestamp",
                    column="first_observed_at",
                    missing=_NEVER,
                    nullable=False,
                ),
                sort_key(
                    "last_observed_at",
                    _E.last_observed_at,
                    "timestamp",
                    column="last_observed_at",
                    missing=_NEVER,
                    nullable=False,
                ),
                sort_key(
                    "is_foreign_security_principal",
                    _E.is_foreign_security_principal,
                    "bool",
                    column="is_foreign_security_principal",
                    missing=_NEVER,
                    nullable=False,
                    order="false, true",
                ),
            )
        },
    )


GROUP_MEMBERS: Final = _direct_listing(
    "identity.group_members", "/api/v1/groups/{identifier}/members", _E.member_key, _E.member_sid
)
PRINCIPAL_GROUPS: Final = _direct_listing(
    "identity.principal_groups",
    "/api/v1/principals/{identifier}/groups",
    _E.group_key,
    _E.group_sid,
)


class MembershipRepository:
    """Principal lookup, direct membership listing, and graph adjacency."""

    def __init__(self, session: AsyncSession, edge_fetch_limit: int = MAX_EDGES_CEILING) -> None:
        self._session = session
        self._edge_fetch_limit = max(1, min(edge_fetch_limit, EDGE_FETCH_CEILING))
        self._edges_fetched = 0

    @property
    def session(self) -> AsyncSession:
        """The session every read runs against.

        Exposed so that a repository which *wraps* this one -- the as-of forms in
        :mod:`app.history.repository`, the overlay forms in
        :mod:`app.simulation.repositories` -- can construct itself over the same connection
        instead of reaching for a private attribute. Read-only: a repository does not hand
        out the ability to replace its own session.
        """
        return self._session

    @property
    def edge_fetch_limit(self) -> int:
        """Rows this repository will read before it stops. Exposed so the pairing is testable."""
        return self._edge_fetch_limit

    @property
    def edges_fetched(self) -> int:
        """Edge rows read so far. Exposed so a request can report its own cost."""
        return self._edges_fetched

    # -------------------------------------------------------- adjacency provider

    async def neighbors(
        self, direction: Direction, keys: Sequence[str]
    ) -> Mapping[str, Sequence[GraphEdge]]:
        """Every edge leading out of ``keys`` in ``direction``, in one query per chunk."""
        if not keys:
            return {}
        origin = (
            current_membership_edges.c.group_key
            if direction is Direction.DOWN
            else current_membership_edges.c.member_key
        )
        far = (
            current_membership_edges.c.member_key
            if direction is Direction.DOWN
            else current_membership_edges.c.group_key
        )

        result: dict[str, list[GraphEdge]] = {key: [] for key in keys}
        for chunk in _chunks(list(dict.fromkeys(keys)), KEY_CHUNK):
            remaining = self._edge_fetch_limit - self._edges_fetched
            if remaining <= 0:
                break
            statement = (
                select(*_EDGE_COLUMNS)
                .where(origin == any_(bindparam("keys", chunk, type_=ARRAY(Text))))
                # Deterministic order so that a truncated fetch truncates the same way
                # twice: an unstable prefix would make one bounded answer differ from the
                # next for no visible reason.
                .order_by(origin, far, current_membership_edges.c.edge_key)
                .limit(remaining)
            )
            rows = (await self._session.execute(statement)).mappings().all()
            self._edges_fetched += len(rows)
            for row in rows:
                edge = graph_edge(row)
                result[edge.origin(direction)].append(edge)
        return result

    # ------------------------------------------------------------------ lookup

    async def get_principal(self, principal_key: str) -> PrincipalRecord | None:
        row = (
            (
                await self._session.execute(
                    select(current_principals).where(
                        current_principals.c.principal_key == principal_key
                    )
                )
            )
            .mappings()
            .one_or_none()
        )
        return None if row is None else principal_record(row)

    async def resolve(self, identifier: str, host_key: str | None = None) -> PrincipalResolution:
        """Find a principal by storage key or by bare SID.

        A host-scoped key (``fs01|S-1-5-32-544``) is exact. A bare SID is exact for anything
        a domain issued, and deliberately ambiguous for a BUILTIN SID observed on several
        computers: pass ``host_key`` to name which one.

        **``host_key`` is asked first**, when the identifier is a bare SID. The host-scoped
        key is what the caller asked for, and answering with an unscoped principal that
        merely shares the SID would make ``?host=`` silently mean nothing — in exactly the
        case it exists for. A domain that reports its own ``BUILTIN\\Administrators``
        occupies the bare ``S-1-5-32-544`` key, so without this the scoped lookup for FS01's
        local group would be answered with the domain's group instead.

        Failing that, ``host_key`` only widens the search: a domain user is a perfectly good
        answer to "this SID, on FS01", because a domain principal has no host and scoping it
        to one would fragment one user into one node per server.
        """
        sid = Sid.try_parse(identifier)

        if host_key is not None and sid is not None:
            scoped = await self.get_principal(f"{host_key.casefold()}|{sid.value}")
            if scoped is not None:
                return PrincipalResolution(record=scoped)

        exact = await self.get_principal(identifier)
        if exact is not None:
            return PrincipalResolution(record=exact)

        if sid is None:
            return PrincipalResolution(record=None)

        statement = select(current_principals).where(current_principals.c.sid == sid.value)
        if host_key is not None:
            # Nothing is scoped to this host, so only unscoped principals can answer. The
            # host-scoped lookup above already ruled the other case out.
            statement = statement.where(current_principals.c.host_key.is_(None))
        rows = (
            (await self._session.execute(statement.order_by(current_principals.c.principal_key)))
            .mappings()
            .all()
        )
        records = tuple(principal_record(row) for row in rows)
        if len(records) == 1:
            return PrincipalResolution(record=records[0])
        return PrincipalResolution(record=None, candidates=records)

    async def principals_by_keys(self, keys: Sequence[str]) -> dict[str, PrincipalRecord]:
        """Load many principals at once, for labelling a traversal's results."""
        found: dict[str, PrincipalRecord] = {}
        for chunk in _chunks(list(dict.fromkeys(keys)), KEY_CHUNK):
            rows = (
                (
                    await self._session.execute(
                        select(current_principals).where(
                            current_principals.c.principal_key
                            == any_(bindparam("keys", chunk, type_=ARRAY(Text)))
                        )
                    )
                )
                .mappings()
                .all()
            )
            for row in rows:
                record = principal_record(row)
                found[record.principal_key] = record
        return found

    async def aliases_for(self, principal_key: str) -> tuple[AliasRecord, ...]:
        """Every name observed for a principal, newest observation first."""
        rows = (
            (
                await self._session.execute(
                    select(principal_aliases)
                    .where(principal_aliases.c.principal_key == principal_key)
                    .order_by(
                        principal_aliases.c.last_observed_at.desc(),
                        principal_aliases.c.alias_kind,
                        principal_aliases.c.value_folded,
                    )
                )
            )
            .mappings()
            .all()
        )
        return tuple(
            AliasRecord(
                alias_kind=row["alias_kind"],
                value=row["value"],
                first_observed_at=row["first_observed_at"],
                last_observed_at=row["last_observed_at"],
            )
            for row in rows
        )

    async def list_principals(
        self,
        kinds: Sequence[PrincipalKind],
        *,
        term: str | None = None,
        limit: int = DEFAULT_PAGE_SIZE,
        request: ListRequest | None = None,
    ) -> Page[ListedPrincipal]:
        """Principals of the given kinds, in the request's order, optionally narrowed by ``term``.

        Keyset on ``(sort expression, principal_key)``, so page forty costs what page one
        does. The two degree columns are correlated counts over indexed edge columns, one
        pair per row on the page, never a traversal: an effective count would be a bounded
        graph walk per row.
        """
        page_size = max(1, min(limit, MAX_PAGE_SIZE))
        base: Select[Any] = select(
            current_principals,
            _DIRECT_MEMBERS.label("direct_member_count"),
            _DIRECT_GROUPS.label("direct_group_count"),
        )
        request = request or ListRequest.first_page(PRINCIPALS)
        fetched = await fetch_page(
            self._session,
            request,
            _with_degree_join(base, request.sort.name),
            filters=[_listing_filter(kinds, term)],
            limit=page_size,
        )
        items = tuple(
            ListedPrincipal(
                record=principal_record(row),
                direct_member_count=int(row["direct_member_count"]),
                direct_group_count=int(row["direct_group_count"]),
            )
            for row in fetched.rows
        )
        return Page(items=items, has_more=fetched.has_more, next_key=fetched.next_key)

    async def count_principals(
        self, kinds: Sequence[PrincipalKind], *, term: str | None = None
    ) -> int:
        """Exact size of the set :meth:`list_principals` pages through."""
        return int(
            (
                await self._session.execute(
                    select(func.count())
                    .select_from(current_principals)
                    .where(_listing_filter(kinds, term))
                )
            ).scalar_one()
        )

    async def is_known(self, key: str) -> bool:
        """Whether anything at all is stored about a key.

        A key with no principal row can still be a real node: an edge may name a member no
        run has described yet. Both count as known, because answering "no such principal"
        for a SID that demonstrably appears in a group would hide a real membership.
        """
        statement = select(
            select(current_principals.c.principal_key)
            .where(current_principals.c.principal_key == key)
            .exists()
            .label("as_principal"),
            select(current_membership_edges.c.edge_key)
            .where(
                or_(
                    current_membership_edges.c.group_key == key,
                    current_membership_edges.c.member_key == key,
                )
            )
            .exists()
            .label("as_endpoint"),
        )
        row = (await self._session.execute(statement)).one()
        return bool(row.as_principal or row.as_endpoint)

    async def keys_with_members(self, keys: Sequence[str]) -> frozenset[str]:
        """Which of these keys ADG holds at least one membership edge *into*.

        The question behind it is not "is this a group" but "has anybody looked inside it".
        An effective-access answer turns on that distinction: an ACE naming a group whose
        membership was never collected cannot rule anybody out, so "the subject is not in
        it" is ignorance rather than a conclusion, and reporting the two alike is how a real
        grant disappears from an audit.

        One query for the whole set, because the caller asks it once per resolution with
        every trustee on the ACL — a per-trustee existence check would put an N+1 on the
        most-used endpoint in the engine.
        """
        unique = sorted(set(keys))
        if not unique:
            return frozenset()
        statement = (
            select(current_membership_edges.c.group_key)
            .where(current_membership_edges.c.group_key.in_(unique))
            .group_by(current_membership_edges.c.group_key)
        )
        rows = (await self._session.execute(statement)).all()
        return frozenset(row[0] for row in rows)

    # ------------------------------------------------- direct membership listing

    async def direct_members(
        self,
        group_key: str,
        *,
        limit: int = DEFAULT_PAGE_SIZE,
        request: ListRequest | None = None,
    ) -> Page[DirectEdgeRecord]:
        """Principals directly inside ``group_key``, ordered as requested (default: member key)."""
        return await self._direct(
            anchor=current_membership_edges.c.group_key,
            anchor_value=group_key,
            counterpart=current_membership_edges.c.member_key,
            listing=GROUP_MEMBERS,
            limit=limit,
            request=request,
        )

    async def direct_groups(
        self,
        member_key: str,
        *,
        limit: int = DEFAULT_PAGE_SIZE,
        request: ListRequest | None = None,
    ) -> Page[DirectEdgeRecord]:
        """Groups that directly contain ``member_key``, ordered as requested (default: key)."""
        return await self._direct(
            anchor=current_membership_edges.c.member_key,
            anchor_value=member_key,
            counterpart=current_membership_edges.c.group_key,
            listing=PRINCIPAL_GROUPS,
            limit=limit,
            request=request,
        )

    async def _direct(
        self,
        *,
        anchor: Any,
        anchor_value: str,
        counterpart: Any,
        listing: Listing,
        limit: int,
        request: ListRequest | None,
    ) -> Page[DirectEdgeRecord]:
        page_size = max(1, min(limit, MAX_PAGE_SIZE))
        # Only edge columns are selected: principals and membership_edges share eight column
        # names (host_key, source_key, the four observation columns, created_at, updated_at),
        # so selecting both would silently resolve each of them to whichever came last. The
        # principals join exists to sort on the other end's name, and to nothing else.
        base: Select[Any] = (
            select(
                *_EDGE_COLUMNS,
                current_membership_edges.c.first_observed_at,
                current_membership_edges.c.last_observed_at,
                current_membership_edges.c.last_observed_run_id,
                counterpart.label("counterpart_key"),
            )
            .select_from(
                current_membership_edges.outerjoin(
                    current_principals, current_principals.c.principal_key == counterpart
                )
            )
            .where(anchor == anchor_value)
        )
        fetched = await fetch_page(
            self._session,
            request or ListRequest.first_page(listing),
            base,
            limit=page_size,
        )
        visible = fetched.rows
        labels = await self.principals_by_keys([row["counterpart_key"] for row in visible])

        items = tuple(
            DirectEdgeRecord(
                edge=graph_edge(row),
                counterpart_key=row["counterpart_key"],
                counterpart=labels.get(row["counterpart_key"]),
                first_observed_at=row["first_observed_at"],
                last_observed_at=row["last_observed_at"],
                last_observed_run_id=row["last_observed_run_id"],
            )
            for row in visible
        )
        return Page(items=items, has_more=fetched.has_more, next_key=fetched.next_key)

    async def count_direct(
        self, *, group_key: str | None = None, member_key: str | None = None
    ) -> int:
        """Exact count of direct edges on one side. Cheap: both endpoints are indexed."""
        if (group_key is None) == (member_key is None):
            raise ValueError("Count exactly one side: pass group_key or member_key, not both.")
        column = (
            current_membership_edges.c.group_key
            if group_key is not None
            else current_membership_edges.c.member_key
        )
        value = group_key if group_key is not None else member_key
        return int(
            (
                await self._session.execute(
                    select(func.count())
                    .select_from(current_membership_edges)
                    .where(column == value)
                )
            ).scalar_one()
        )


#: The record constructors are public so that :mod:`app.history.repository` can rebuild
#: the same records from a version's stored state. One constructor per record, used by
#: both the current-state read and the point-in-time read, is what keeps a historical
#: answer from being a differently-shaped object than the live one it is compared with.
def graph_edge(row: RowLike) -> GraphEdge:
    return GraphEdge(
        edge_key=row["edge_key"],
        group_key=row["group_key"],
        member_key=row["member_key"],
        kind=MembershipEdgeKind(row["edge_kind"]),
        host_key=row["host_key"],
        member_kind=_optional_kind(row["member_kind"]),
        is_foreign_security_principal=bool(row["is_foreign_security_principal"]),
    )


def _optional_kind(value: str | None) -> PrincipalKind | None:
    return None if value is None else PrincipalKind(value)


def principal_record(row: RowLike) -> PrincipalRecord:
    return PrincipalRecord(
        principal_key=row["principal_key"],
        sid=row["sid"],
        principal_kind=PrincipalKind(row["principal_kind"]),
        host_key=row["host_key"],
        domain_sid=row["domain_sid"],
        display_name=row["display_name"],
        sam_account_name=row["sam_account_name"],
        user_principal_name=row["user_principal_name"],
        distinguished_name=row["distinguished_name"],
        group_scope=row["group_scope"],
        group_type=row["group_type"],
        enabled=row["enabled"],
        is_deleted=bool(row["is_deleted"]),
        unresolved_reason=row["unresolved_reason"],
        last_known_name=row["last_known_name"],
        first_observed_at=row["first_observed_at"],
        first_observed_run_id=row["first_observed_run_id"],
        last_observed_at=row["last_observed_at"],
        last_observed_run_id=row["last_observed_run_id"],
    )


def _listing_filter(kinds: Sequence[PrincipalKind], term: str | None) -> Any:
    """The directory's WHERE clause: these kinds, and a substring of a SID or of a name.

    The term is a case-insensitive substring of the SID, display name, account name, UPN or
    last known name (``%``, ``_`` and ``\\`` in it match themselves), the rule every other list
    follows. ``DOMAIN\\name`` also matches on the part after the backslash, as a substring of
    the name fields: ADG stores the account name, not the NetBIOS domain in front of it. A bare
    ``DOMAIN\\`` has no name part and is matched as typed (an empty part would match everyone).
    """
    c = current_principals.c
    clauses: list[Any] = [c.principal_kind.in_([kind.value for kind in kinds])]
    text = (term or "").strip()
    if text:
        names = (c.display_name, c.sam_account_name, c.user_principal_name, c.last_known_name)
        match = substring(text, c.sid, *names)
        name = text.rsplit("\\", 1)[-1]
        if name and name != text:
            match = or_(match, substring(name, *names))
        clauses.append(match)
    return and_(*clauses)


def _chunks(values: list[str], size: int) -> Iterator[list[str]]:
    for start in range(0, len(values), size):
        yield values[start : start + size]
