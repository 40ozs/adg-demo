"""Server-side sorting and the keyset cursor (v2) every sortable list shares (D-ADG-1, PLAN §1).

One module, one way to declare a list. A route declares a :class:`Listing` (its record key and
its sort keys), builds a ``SELECT`` that carries its columns and its **scope** (authorization),
and hands both to :func:`fetch_page`. Nothing here is specific to a route.

**Order.** ``(sort expression ASC|DESC NULLS LAST, record key ASC|DESC)``. A missing, unknown,
unavailable or not-applicable value is ``NULL`` in the expression, so it sorts last in both
directions; there are no sentinels and no empty-string stand-ins. Text sorts case-insensitively
(``lower()``, the database collation), SIDs by numeric sub-authority, enumerations by a
documented *presentation* order that is never a severity or privilege hierarchy.

**Cursor v2.** ``{"v":2,"s":<sort>,"c":<context digest>,"k":<anchor record key>}``, base64url.
It carries no column value. The server re-reads the anchor row's sort tuple by its key, in the
route's own scope, and continues after it, so a value the caller may not see cannot travel
through a cursor and a cursor cannot be edited into a different position. The digest binds the
cursor to the route, its path parameters, the normalized filters, the sort, the caller's
subject and the caller's capability set: a cursor replayed against anything else is refused
(``422 invalid_cursor``), as is one whose anchor is no longer readable (reason ``stale``) and
one in the pre-v2 format.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Annotated, Any, Final, Generic, Literal, Protocol, TypeVar
from uuid import UUID

import sqlalchemy as sa
from fastapi import HTTPException, Query, status
from sqlalchemy import ColumnElement, Select
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.principal import AuthenticatedPrincipal

__all__ = [
    "CURSOR_BINDING",
    "LISTINGS",
    "SEARCH_MAX",
    "SEARCH_MIN",
    "SORT_ORDERS",
    "InvalidSort",
    "ListRequest",
    "Listing",
    "Part",
    "SearchQuery",
    "SortKey",
    "SortNotAvailable",
    "SortQuery",
    "count_rows",
    "fetch_page",
    "numeric_sid",
    "order_by",
    "rank",
    "sort_key",
    "text_ci",
    "which",
]

#: What an issued cursor is bound to (ebm.query/1 ``cursor_binding``): the list, its filters,
#: the caller, the caller's capability set and the sort. Declared on every sortable list.
CURSOR_BINDING: Final = ["list", "query", "caller", "role_set", "sort"]

#: Every declared list by id, filled as the declaring modules import. The contract table, the
#: qualification matrix and the test that every key is covered all read this one registry.
LISTINGS: Final[dict[str, Declared]] = {}

#: ``?sort=<key>`` or ``?sort=-<key>``. The allowed keys and the default are appended to this
#: description by ``app.contracts.query`` from the route's :class:`Listing`.
SortQuery = Annotated[
    str | None, Query(max_length=65, description="Order: a key, with a leading `-` for descending.")
]

#: ``?q=``: a case-insensitive substring over a list's documented fields (D-ADG-9). The same
#: bounds on every list; ``/principals?q=`` keeps its older prefix meaning (SEARCH-FIELDS.md).
SEARCH_MIN: Final = 2
SEARCH_MAX: Final = 256
SearchQuery = Annotated[
    str | None,
    Query(
        max_length=SEARCH_MAX,
        description=(
            f"Search: a case-insensitive substring of the list's documented fields, "
            f"{SEARCH_MIN} to {SEARCH_MAX} characters (a shorter or blank one is refused with "
            "422). It combines with every filter, the sort and paging."
        ),
    ),
]

_MAX_CURSOR_LENGTH: Final = 2048  # ebm.page/1 next_cursor maxLength
_MAX_KEY_LENGTH: Final = 512  # models.schema.KEY_LENGTH
_SORT_TOKEN: Final = re.compile(r"^-?[a-z][a-z0-9_]{0,63}$")
_DIGEST_LENGTH: Final = 32
Kind = Literal["text", "int", "timestamp", "bool", "array"]
_TYPES: Final[Mapping[Kind, Any]] = {
    "text": sa.Text(),
    "int": sa.BigInteger(),
    "timestamp": sa.DateTime(timezone=True),
    "bool": sa.Boolean(),
    "array": ARRAY(sa.BigInteger()),
}


class Declared(Protocol):
    """What the contract, the qualification matrix and the generic tests read of any list:
    an SQL-ordered :class:`Listing` or an in-memory :class:`MemoryListing`."""

    @property
    def id(self) -> str: ...
    @property
    def route(self) -> str: ...
    @property
    def default(self) -> str: ...
    @property
    def sort_names(self) -> tuple[str, ...]: ...
    @property
    def sorts(self) -> Mapping[str, Any]: ...
    @property
    def parse_key(self) -> Callable[[str], Any]: ...


class InvalidCursor(ValueError):
    """A cursor was malformed or belongs to a different endpoint. Maps to HTTP 422.

    Rejected rather than ignored: silently restarting from the first page would make a
    client's second page look like a complete result set.

    ``reason`` is value-free and machine-readable: ``malformed``, ``format`` (a pre-v2 cursor),
    ``context`` (issued for another route, filter, sort or caller) or ``stale`` (its anchor is
    no longer readable, so the client restarts at page 1).
    """

    def __init__(self, message: str, *, reason: str = "malformed") -> None:
        super().__init__(message)
        self.reason = reason


class InvalidSort(ValueError):
    """The ``sort`` value is not one this list declares. Maps to 422 ``invalid_sort``."""

    def __init__(self, message: str, *, allowed: Sequence[str], field: str = "sort") -> None:
        super().__init__(message)
        self.allowed = tuple(allowed)
        self.field = field


class SortNotAvailable(ValueError):
    """The sort is declared but cannot be answered completely here. Maps to 422
    ``sort_not_available``: the previous order stays, and ``reason`` says why and what narrows."""

    def __init__(
        self,
        message: str,
        *,
        reason: str,
        narrowing: Sequence[str] = (),
        facts: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.reason = reason
        self.narrowing = tuple(narrowing)
        #: Numbers that explain the refusal (the cap, the count it was measured against).
        self.facts = dict(facts or {})


@dataclass(frozen=True, eq=False)
class Part:
    """One term of a sort: an expression whose ``NULL`` means missing.

    ``reverse`` makes the key's ascending direction the expression's descending one (a rank
    whose first click should be the highest). ``nullable=False`` is a promise the column is
    ``NOT NULL`` and lets the plain index order serve.
    """

    expr: ColumnElement[Any]
    nullable: bool = True
    reverse: bool = False


@dataclass(frozen=True, eq=False)
class SortKey:
    """One sortable column: its terms, and the text the qualification matrix publishes."""

    name: str
    parts: tuple[Part, ...]
    column: str
    sql: str
    missing: str
    order: str = "typed"


@dataclass(frozen=True, eq=False)
class Listing:
    """A list's declaration: its record key, its keys and its default order."""

    id: str
    route: str
    key: ColumnElement[Any]
    key_name: str
    sorts: Mapping[str, SortKey]
    default: str
    #: How the anchor key in a cursor is read back (``UUID`` for a uuid key).
    parse_key: Callable[[str], Any] = str
    #: Text of ``key`` for the cursor.
    key_text: Callable[[Any], str] = str
    note: str = ""
    sort_names: tuple[str, ...] = field(init=False)

    def __post_init__(self) -> None:
        if (
            _SORT_TOKEN.fullmatch(self.default) is None
            or self.default.lstrip("-") not in self.sorts
        ):
            raise ValueError(f"{self.id}: the default {self.default!r} is not a declared key")
        object.__setattr__(self, "sort_names", tuple(self.sorts))
        if self.id in LISTINGS:
            raise ValueError(f"{self.id}: declared twice")
        LISTINGS[self.id] = self


def sort_key(
    name: str,
    expr: ColumnElement[Any],
    kind: Kind,
    *,
    column: str,
    missing: str,
    nullable: bool = True,
    then: Sequence[Part] = (),
    order: str = "typed",
    sql: str | None = None,
    reverse: bool = False,
) -> SortKey:
    """A sort key over one expression of type ``kind`` (plus secondary ``then`` terms)."""
    typed = sa.type_coerce(expr, _TYPES[kind])
    return SortKey(
        name=name,
        parts=(Part(typed, nullable=nullable, reverse=reverse), *then),
        column=column,
        sql=sql or str(expr.compile(compile_kwargs={"literal_binds": True}))[:200],
        missing=missing,
        order=order,
    )


def search_term(q: str | None) -> str | None:
    """The trimmed ``q``, or ``None`` when absent. A present term outside the bounds is a 422."""
    if q is None:
        return None
    term = q.strip()
    if not SEARCH_MIN <= len(term) <= SEARCH_MAX:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                f"A search term needs {SEARCH_MIN} to {SEARCH_MAX} characters. Leave q out to "
                "list everything."
            ),
        )
    return term


def escape_like(term: str) -> str:
    """Neutralize LIKE wildcards so a typed ``%`` or ``_`` means itself."""
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def substring(term: str, *columns: ColumnElement[Any]) -> ColumnElement[bool]:
    """``col ILIKE '%term%'`` over any of ``columns`` (text; others are cast), wildcards escaped."""
    pattern = f"%{escape_like(term)}%"
    return sa.or_(*(sa.cast(column, sa.Text()).ilike(pattern, escape="\\") for column in columns))


def text_ci(*columns: ColumnElement[Any]) -> ColumnElement[Any]:
    """``lower(coalesce(...))``: case-insensitive text; ``NULL`` only if every column is."""
    inner = columns[0] if len(columns) == 1 else sa.func.coalesce(*columns)
    return sa.func.lower(inner)


def rank(expr: ColumnElement[Any], order: Sequence[str]) -> ColumnElement[Any]:
    """A documented presentation order as a rank; a value outside it is missing (``NULL``)."""
    return sa.case({value: index for index, value in enumerate(order)}, value=expr, else_=None)


def numeric_sid(column: ColumnElement[Any]) -> ColumnElement[Any]:
    """A SID's sub-authorities as a ``bigint[]`` (``S-1-5-21-7-1104`` is ``{1,5,21,7,1104}``).

    Array comparison is lexicographic, so ``-512`` sorts before ``-1104``. Text that is not a
    well-formed SID is missing rather than an error.
    """
    return sa.case(
        (
            column.op("~")(r"^S-1(-[0-9]{1,10})+$"),
            sa.cast(
                sa.func.array_remove(sa.func.string_to_array(column, "-"), "S"),
                ARRAY(sa.BigInteger()),
            ),
        ),
        else_=None,
    )


#: The documented orders (D-ADG-5): presentation order only, never a risk or privilege
#: hierarchy. Each names exactly the values of its enumeration (a test holds that).
SORT_ORDERS: Final[Mapping[str, tuple[str, ...]]] = {
    "severity": ("critical", "high", "medium", "low", "informational"),
    "confidence": ("confirmed", "probable", "possible"),
    "finding_status": ("open", "resolved"),
    "scan_status": ("failed", "partial", "canceled", "running", "pending", "succeeded"),
    "campaign_status": ("draft", "active", "closed", "canceled"),
    "item_status": ("pending", "decided"),
    "item_certainty": ("observed", "inferred", "backfilled", "unobserved"),
    "certainty": ("certain", "at_most", "at_least", "uncertain"),
    "ace_type": ("deny", "allow"),
    "ace_source": ("explicit", "inherited"),
    "share_permission": ("read", "change", "full"),
    "principal_kind": (
        "user",
        "managed_service_account",
        "domain_group",
        "local_group",
        "computer",
        "well_known",
        "foreign_security_principal",
        "unresolved",
    ),
    "group_scope": ("global", "domain_local", "universal", "builtin_local", "unknown"),
    "edge_kind": (
        "directory_group_member",
        "primary_group",
        "local_group_member",
        "well_known_implicit",
    ),
    "share_type": ("disk", "print", "ipc", "device", "unknown"),
    "alert_state": ("open", "notice", "resolved"),
    "access_outcome": ("granted", "denied", "no_grant", "indeterminate"),
    "limiting_layer": ("both", "smb_share", "ntfs", "none", "unknown"),
    "change_action": ("added", "modified", "removed", "first_observed"),
    "change_significance": ("security", "metadata", "noise", "undetermined"),
    "change_severity": ("critical", "high", "medium", "low", "info"),
    "change_direction": ("broadened", "narrowed", "mixed", "neutral", "undetermined"),
    "alert_transition": ("raised", "reopened", "repeated", "suppressed", "resolved"),
    "suppression_reason": ("identical_content", "within_cooldown", "watch_disabled"),
}


# ----------------------------------------------------------------------------- the request


@dataclass(frozen=True)
class ListRequest:
    """One request against a listing: its parsed sort and its (validated) cursor."""

    listing: Listing
    token: str
    descending: bool
    sort: SortKey
    digest: str
    after: str | None
    #: Values for named bind parameters inside this listing's expressions (a sort key that
    #: compares against something only the request knows, such as the current baseline).
    params: Mapping[str, Any] = field(default_factory=dict)

    @classmethod
    def build(
        cls,
        listing: Listing,
        *,
        sort: str | None,
        cursor: str | None,
        caller: AuthenticatedPrincipal,
        path: Mapping[str, str] | None = None,
        filters: Mapping[str, Any] | None = None,
        params: Mapping[str, Any] | None = None,
        sort_field: str = "sort",
    ) -> ListRequest:
        """Parse ``sort`` (422 ``invalid_sort`` if unknown) and bind/validate ``cursor``."""
        token = sort if sort is not None else listing.default
        if _SORT_TOKEN.fullmatch(token) is None or token.lstrip("-") not in listing.sorts:
            raise InvalidSort(
                f"Sort {token[:64]!r} is not offered here. Use one of: "
                f"{', '.join(listing.sort_names)}; a leading '-' reverses it.",
                allowed=listing.sort_names,
                field=sort_field,
            )
        digest = context_digest(listing, token, caller, path or {}, filters or {})
        return cls(
            listing=listing,
            token=token,
            descending=token.startswith("-"),
            sort=listing.sorts[token.lstrip("-")],
            digest=digest,
            after=None if cursor is None else _decode(cursor, listing, token, digest),
            params=params or {},
        )

    @classmethod
    def sorted_by(cls, listing: Listing, sort: str | None) -> ListRequest:
        """A sort with no cursor and no caller: a bounded list that is capped, not paged."""
        token = sort if sort is not None else listing.default
        if _SORT_TOKEN.fullmatch(token) is None or token.lstrip("-") not in listing.sorts:
            raise InvalidSort(
                f"Sort {token[:64]!r} is not offered here. Use one of: "
                f"{', '.join(listing.sort_names)}; a leading '-' reverses it.",
                allowed=listing.sort_names,
            )
        return cls(
            listing=listing,
            token=token,
            descending=token.startswith("-"),
            sort=listing.sorts[token.lstrip("-")],
            digest="",
            after=None,
        )

    @classmethod
    def first_page(cls, listing: Listing) -> ListRequest:
        """The default order from its start, for an internal read that has no caller or cursor."""
        token = listing.default
        return cls(
            listing=listing,
            token=token,
            descending=token.startswith("-"),
            sort=listing.sorts[token.lstrip("-")],
            digest="",
            after=None,
        )

    def cursor_for(self, record_key: Any) -> str:
        """The cursor that continues after the row with this record key."""
        raw = json.dumps(
            {"v": 2, "s": self.token, "c": self.digest, "k": self.listing.key_text(record_key)},
            separators=(",", ":"),
            sort_keys=True,
            ensure_ascii=False,
        ).encode()
        return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def normalized(filters: Mapping[str, Any]) -> dict[str, Any]:
    """Filters as the digest sees them: absent and empty ones dropped, sets sorted."""
    out: dict[str, Any] = {}
    for name, value in filters.items():
        if value is None or value == [] or value == () or value == "":
            continue
        if isinstance(value, (list, tuple, set, frozenset)):
            out[name] = sorted(str(item) for item in value)
        else:
            out[name] = str(value)
    return out


def context_digest(
    listing: Declared,
    token: str,
    caller: AuthenticatedPrincipal,
    path: Mapping[str, str],
    filters: Mapping[str, Any],
) -> str:
    """sha256 over the route, its path parameters, the filter set, the sort and the caller."""
    document = {
        "r": listing.route,
        "p": {name: str(value) for name, value in sorted(path.items())},
        "f": normalized(filters),
        "s": token,
        "u": caller.subject,
        "c": sorted(capability.value for capability in caller.granted),
    }
    raw = json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(raw).hexdigest()[:_DIGEST_LENGTH]


#: The sentences the other lists already use for these refusals (``app.api.pagination``), so a
#: client and a golden test see one wording whichever list refused.
_REFUSALS: Final = {
    "malformed": (
        "This is not a cursor this API issued. Cursors are opaque: pass back the "
        "next_cursor value from a previous response, unmodified."
    ),
    "format": (
        "This cursor was issued by a different endpoint. A cursor is only valid for the "
        "query that produced it; reusing one elsewhere would page through the wrong set."
    ),
    "context": (
        "This cursor was issued by a different endpoint, filter, sort or caller. A cursor is "
        "only valid for the query that produced it; reusing one elsewhere would page through "
        "the wrong set."
    ),
    "stale": (
        "The row this cursor continues after is no longer there for you. Start again from the "
        "first page."
    ),
}


def _refuse(reason: str) -> InvalidCursor:
    return InvalidCursor(_REFUSALS[reason], reason=reason)


def _decode(cursor: str, listing: Declared, token: str, digest: str) -> str:
    if len(cursor) > _MAX_CURSOR_LENGTH:
        raise _refuse("malformed")
    try:
        payload = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
    except (binascii.Error, UnicodeDecodeError, ValueError):
        raise _refuse("malformed") from None
    if not isinstance(payload, dict):
        raise _refuse("malformed")
    if payload.get("v") != 2:
        raise _refuse("format")  # the pre-v2 cursors carried a "t"
    if "o" in payload and "k" not in payload:
        raise _refuse("format")  # the offset + basis form belongs to another kind of list
    anchor, sort, bound = payload.get("k"), payload.get("s"), payload.get("c")
    if not (isinstance(anchor, str) and isinstance(sort, str) and isinstance(bound, str)):
        raise _refuse("malformed")
    if not anchor or len(anchor) > _MAX_KEY_LENGTH or set(payload) != {"v", "s", "c", "k"}:
        raise _refuse("malformed")
    if sort != token or bound != digest:
        raise _refuse("context")
    try:
        listing.parse_key(anchor)
    except ValueError:
        raise _refuse("malformed") from None
    return anchor


# -------------------------------------------------------------------------------- the query


def _terms(request: ListRequest) -> list[tuple[ColumnElement[Any], bool, bool]]:
    """(expression, descending, nullable) for each term, the record key last."""
    terms = [
        (part.expr, request.descending != part.reverse, part.nullable)
        for part in request.sort.parts
    ]
    terms.append((request.listing.key, request.descending, False))
    return terms


def _after(
    terms: Sequence[tuple[ColumnElement[Any], bool, bool]], anchor: Sequence[Any]
) -> ColumnElement[bool]:
    """Rows strictly after the anchor in (NULLS LAST) lexicographic order."""
    branches: list[ColumnElement[bool]] = []
    equal: list[ColumnElement[bool]] = []
    for (expr, descending, nullable), value in zip(terms, anchor, strict=True):
        if value is None:
            equal.append(expr.is_(None))
            continue
        bound = sa.literal(value, type_=expr.type)
        beyond = expr < bound if descending else expr > bound
        if nullable:
            beyond = sa.or_(beyond, expr.is_(None))
        branches.append(sa.and_(*equal, beyond))
        equal.append(expr == bound)
    return sa.or_(*branches) if branches else sa.false()


@dataclass(frozen=True)
class Fetched:
    rows: list[Any]
    has_more: bool
    #: The record key of the last row, when ``has_more``: what ``cursor_for`` continues after.
    next_key: Any | None


async def fetch_page(
    session: AsyncSession,
    request: ListRequest,
    base: Select[Any],
    *,
    filters: Sequence[ColumnElement[bool]] = (),
    limit: int,
) -> Fetched:
    """One page: ``base`` (columns, joins, scope) narrowed by ``filters``, in the request's order.

    ``base`` carries the route's authorization; the anchor is re-read through it **without**
    the user filters, so a row whose status changed since the last page still anchors, while a
    row deleted or no longer in scope refuses the cursor as stale.
    """
    terms = _terms(request)
    statement = base.where(*filters).params(**request.params)
    if request.after is not None:
        statement = statement.where(_after(terms, await _anchor(session, request, base, terms)))
    rows = list(
        (await session.execute(statement.order_by(*order_by(request)).limit(limit + 1))).mappings()
    )
    has_more = len(rows) > limit
    visible = rows[:limit]
    return Fetched(
        rows=visible,
        has_more=has_more,
        next_key=visible[-1][request.listing.key_name] if has_more and visible else None,
    )


def order_by(request: ListRequest) -> list[ColumnElement[Any]]:
    """The request's ORDER BY: each term in its direction, missing last, the record key last."""
    order: list[ColumnElement[Any]] = []
    for expr, descending, nullable in _terms(request):
        term = expr.desc() if descending else expr.asc()
        order.append(term.nulls_last() if nullable else term)
    return order


async def _anchor(
    session: AsyncSession,
    request: ListRequest,
    base: Select[Any],
    terms: Sequence[tuple[ColumnElement[Any], bool, bool]],
) -> list[Any]:
    assert request.after is not None
    columns = [expr.label(f"_t{index}") for index, (expr, _, _) in enumerate(terms)]
    row = (
        await session.execute(
            base.with_only_columns(*columns, maintain_column_froms=True)
            .where(request.listing.key == request.listing.parse_key(request.after))
            .order_by(None)
            .limit(1)
            .params(**request.params)
        )
    ).one_or_none()
    if row is None:
        raise _refuse("stale")
    return list(row)


async def count_rows(
    session: AsyncSession, base: Select[Any], filters: Sequence[ColumnElement[bool]] = ()
) -> int:
    """The exact size of ``base`` narrowed by ``filters`` (the set a list pages through)."""
    statement = base.where(*filters).order_by(None).subquery()
    return int(
        (await session.execute(sa.select(sa.func.count()).select_from(statement))).scalar_one()
    )


def uuid_key(value: str) -> UUID:
    """``parse_key`` for a uuid record key."""
    return UUID(value)


# ------------------------------------------------------------ in-memory (offset + basis) lists

ItemT = TypeVar("ItemT")
_MAX_OFFSET: Final = 10_000_000


@dataclass(frozen=True, eq=False)
class MemoryKey:
    """One sortable column of a list ordered in memory: its reader and the published text.

    ``read`` returns a comparable value (a number, text already case-folded, a tuple of those)
    or ``None`` for a missing, unknown or not-applicable one, which sorts last in both
    directions. Text is compared by Unicode code point after ``casefold()``: the database
    collation (PQ-1) does not apply here.
    """

    name: str
    read: Callable[[Any], Any]
    column: str
    missing: str
    order: str = "typed"
    sql: str = ""
    evaluates: bool = False
    """True when ordering by this key needs the access engine run over every candidate first
    (so the request is bounded by the evaluate-all cap and budget)."""


@dataclass(frozen=True, eq=False)
class MemoryListing:
    """A list ordered in memory over a bounded set: effective memberships, evaluate-all lists.

    Its cursor is ``{"v":2,"s","c","o":<offset>,"b":<basis>}``: no column value, no key. The
    basis token is a digest of the complete ordering as it stands now, so a page requested
    after the underlying data changed is refused as stale instead of skipping or repeating.
    """

    id: str
    route: str
    key: Callable[[Any], str]
    sorts: Mapping[str, MemoryKey]
    default: str
    parse_key: Callable[[str], Any] = str
    sort_names: tuple[str, ...] = field(init=False)

    def __post_init__(self) -> None:
        if (
            _SORT_TOKEN.fullmatch(self.default) is None
            or self.default.lstrip("-") not in self.sorts
        ):
            raise ValueError(f"{self.id}: the default {self.default!r} is not a declared key")
        object.__setattr__(self, "sort_names", tuple(self.sorts))
        if self.id in LISTINGS:
            raise ValueError(f"{self.id}: declared twice")
        LISTINGS[self.id] = self


def which(sql: Listing | None, memory: MemoryListing, sort: str | None) -> Listing | MemoryListing:
    """Which of a route's two lists answers: the SQL one for a key it has, else the in-memory one.

    A route with two lists publishes the union of their keys, so an unknown key is refused with
    the union (never with one list's keys alone).
    """
    if sort is None:
        return sql or memory
    bare = sort[1:] if sort.startswith("-") else sort
    if sql is not None and bare in sql.sorts:
        return sql
    if bare in memory.sorts:
        return memory
    allowed = (*(sql.sort_names if sql else ()), *memory.sort_names)
    raise InvalidSort(
        f"Sort {sort[:64]!r} is not offered here. Use one of: {', '.join(allowed)}; a leading "
        "'-' reverses it.",
        allowed=allowed,
    )


def memory_key(
    name: str,
    read: Callable[[Any], Any],
    *,
    column: str,
    missing: str,
    order: str = "typed",
    sql: str = "",
    evaluates: bool = False,
) -> MemoryKey:
    return MemoryKey(name, read, column, missing, order, sql or "in memory: " + column, evaluates)


@dataclass(frozen=True)
class MemoryPage(Generic[ItemT]):
    """One page of an in-memory ordering, and what the caller needs to continue and to count."""

    items: list[ItemT]
    has_more: bool
    next_cursor: str | None
    total: int


@dataclass(frozen=True)
class MemoryRequest:
    """A request against a :class:`MemoryListing`: its sort, its digest and its decoded cursor."""

    listing: MemoryListing
    token: str
    descending: bool
    sort: MemoryKey
    digest: str
    offset: int
    basis: str | None

    @classmethod
    def build(
        cls,
        listing: MemoryListing,
        *,
        sort: str | None,
        cursor: str | None,
        caller: AuthenticatedPrincipal,
        path: Mapping[str, str] | None = None,
        filters: Mapping[str, Any] | None = None,
    ) -> MemoryRequest:
        token = sort if sort is not None else listing.default
        if _SORT_TOKEN.fullmatch(token) is None or token.lstrip("-") not in listing.sorts:
            raise InvalidSort(
                f"Sort {token[:64]!r} is not offered here. Use one of: "
                f"{', '.join(listing.sort_names)}; a leading '-' reverses it.",
                allowed=listing.sort_names,
            )
        digest = context_digest(listing, token, caller, path or {}, filters or {})
        offset, basis = (0, None) if cursor is None else _decode_offset(cursor, token, digest)
        return cls(
            listing=listing,
            token=token,
            descending=token.startswith("-"),
            sort=listing.sorts[token.lstrip("-")],
            digest=digest,
            offset=offset,
            basis=basis,
        )

    @property
    def is_default(self) -> bool:
        return self.token == self.listing.default

    def ordered(self, items: Sequence[ItemT]) -> list[ItemT]:
        """Present values in the direction, missing last, the record key breaking ties in the
        same direction."""
        keyed = [(self.sort.read(item), self.listing.key(item), item) for item in items]
        present = [entry for entry in keyed if entry[0] is not None]
        absent = [entry for entry in keyed if entry[0] is None]
        present.sort(key=lambda entry: (entry[0], entry[1]), reverse=self.descending)
        absent.sort(key=lambda entry: entry[1], reverse=self.descending)
        return [entry[2] for entry in (*present, *absent)]

    def page(
        self, items: Sequence[ItemT], *, limit: int, basis_note: str = ""
    ) -> MemoryPage[ItemT]:
        """Order ``items`` completely, then slice. Refuses a cursor whose basis has moved."""
        ordered = self.ordered(items)
        fingerprint = hashlib.sha256()
        fingerprint.update(f"{self.token}|{basis_note}|{len(ordered)}".encode())
        for item in ordered:
            fingerprint.update(f"\n{self.listing.key(item)}|{self.sort.read(item)!r}".encode())
        basis = fingerprint.hexdigest()[:_DIGEST_LENGTH]
        if self.basis is not None and self.basis != basis:
            raise _refuse("stale")
        window = ordered[self.offset : self.offset + limit]
        end = self.offset + len(window)
        more = end < len(ordered)
        return MemoryPage(
            items=window,
            has_more=more,
            next_cursor=self._cursor(end, basis) if more else None,
            total=len(ordered),
        )

    def _cursor(self, offset: int, basis: str) -> str:
        raw = json.dumps(
            {"v": 2, "s": self.token, "c": self.digest, "o": offset, "b": basis},
            separators=(",", ":"),
            sort_keys=True,
        ).encode()
        return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_offset(cursor: str, token: str, digest: str) -> tuple[int, str]:
    if len(cursor) > _MAX_CURSOR_LENGTH:
        raise _refuse("malformed")
    try:
        payload = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
    except (binascii.Error, UnicodeDecodeError, ValueError):
        raise _refuse("malformed") from None
    if not isinstance(payload, dict):
        raise _refuse("malformed")
    if payload.get("v") != 2:
        raise _refuse("format")
    if "k" in payload and "o" not in payload:
        raise _refuse("format")  # a keyset cursor belongs to another kind of list
    offset, sort, bound, basis = (
        payload.get("o"),
        payload.get("s"),
        payload.get("c"),
        payload.get("b"),
    )
    if set(payload) != {"v", "s", "c", "o", "b"}:
        raise _refuse("malformed")  # includes a keyset cursor ("k") offered to an offset list
    if not (isinstance(sort, str) and isinstance(bound, str) and isinstance(basis, str)):
        raise _refuse("malformed")
    if isinstance(offset, bool) or not isinstance(offset, int) or not 0 < offset <= _MAX_OFFSET:
        raise _refuse("malformed")
    if len(basis) != _DIGEST_LENGTH:
        raise _refuse("malformed")
    if sort != token or bound != digest:
        raise _refuse("context")
    return offset, basis
