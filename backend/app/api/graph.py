"""Principal and membership-graph query endpoints.

Every recursive answer here carries a ``traversal`` block saying whether it is complete.
That is not decoration. A bounded traversal that hit a limit has produced a **lower bound**
on membership, and an audit tool that presents a lower bound as an answer understates
access — the most dangerous mistake it can make. Clients must read ``traversal.complete``
before treating an empty or short result as "nobody else".

Identifiers accept either a bare SID or a host-scoped storage key (``fs01|S-1-5-32-544``).
A bare BUILTIN SID that matches several hosts is **not** resolved by picking one: the
request fails with 409 and lists the candidates, because merging one server's local
administrators into another's would invent access that nobody has.
"""

from __future__ import annotations

import datetime as dt
import re
from typing import Annotated, Final, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Path, Query, status
from pydantic import BaseModel, Field

from app.api.deps import PRINTABLE_IDENTIFIER, Session, TraversalBounds, bounds_filters
from app.api.ebm_explanations import ListCoverageField, list_coverage
from app.api.pagination import DEFAULT_LIMIT, MAX_LIMIT, PageInfo, normalize_limit
from app.auth.dependencies import CurrentPrincipal
from app.domain import GraphCycle, MembershipPath, PrincipalKind, Sid, TraversalLimits
from app.listing import (
    SORT_ORDERS,
    ListRequest,
    MemoryListing,
    MemoryRequest,
    SearchQuery,
    SortNotAvailable,
    SortQuery,
    memory_key,
    search_term,
)
from app.repositories import (
    AliasRecord,
    DirectEdgeRecord,
    ListedPrincipal,
    MembershipRepository,
    PrincipalRecord,
)
from app.repositories.membership import GROUP_MEMBERS, PRINCIPAL_GROUPS, PRINCIPALS
from app.services.graph import (
    GROUP_KINDS,
    EffectiveMembership,
    GraphService,
    MemberInclusion,
    PathResult,
    ResolvedNode,
    split_key,
)

router = APIRouter(prefix="/api/v1", tags=["graph"])

__all__ = ["PrincipalSummary", "principal_summary", "resolve_principal", "router"]

IdentifierPath = Annotated[
    str,
    Path(
        min_length=1,
        max_length=512,
        pattern=PRINTABLE_IDENTIFIER,
        description=(
            "A SID (S-1-5-21-...) or a host-scoped storage key (fs01|S-1-5-32-544). "
            "Use ?host= to disambiguate a BUILTIN SID seen on several computers."
        ),
    ),
]

HostQuery = Annotated[
    str | None,
    Query(
        max_length=255,
        description="Host that scopes a local group, when the identifier is a bare SID.",
    ),
]

LimitQuery = Annotated[
    int | None,
    Query(ge=1, le=MAX_LIMIT, description=f"Items per page (default {DEFAULT_LIMIT})."),
]

CursorQuery = Annotated[
    str | None,
    Query(max_length=2048, description="Opaque cursor from a previous response's next_cursor."),
]


# --------------------------------------------------------------------- views


class PrincipalSummary(BaseModel):
    """What is known about one principal, as far as any of it is known."""

    key: str = Field(description="Storage key: the SID, or host|SID for a local group.")
    sid: str
    host_key: str | None = None
    kind: str | None = Field(
        default=None,
        description=(
            "Null when no run has described this principal. The membership that reached it "
            "was still observed; only the description is missing."
        ),
    )
    resolved: bool = Field(description="Whether ADG holds a principal record for this key.")
    is_group: bool | None = Field(
        default=None, description="Null when the kind is unknown, never a guessed false."
    )
    display_name: str | None = None
    sam_account_name: str | None = None
    user_principal_name: str | None = None
    distinguished_name: str | None = None
    group_scope: str | None = None
    group_type: str | None = None
    enabled: bool | None = None
    is_deleted: bool = False
    unresolved_reason: str | None = None
    last_known_name: str | None = None


class AliasView(BaseModel):
    alias_kind: str
    value: str
    first_observed_at: dt.datetime
    last_observed_at: dt.datetime


class PrincipalDetail(PrincipalSummary):
    """A principal, its provenance, every name ever seen for it, and its degree."""

    domain_sid: str | None = None
    first_observed_at: dt.datetime | None = None
    first_observed_run_id: UUID | None = None
    last_observed_at: dt.datetime | None = None
    last_observed_run_id: UUID | None = None
    aliases: list[AliasView] = Field(default_factory=list)
    direct_member_count: int = Field(description="Principals directly inside this one.")
    direct_group_count: int = Field(description="Groups this principal is directly inside.")


class LimitsView(BaseModel):
    max_depth: int
    max_nodes: int
    max_edges: int
    max_paths: int


class TraversalView(BaseModel):
    """Whether the answer above it is the whole answer."""

    complete: bool = Field(
        description=(
            "False means the result is a lower bound: more principals may qualify. Do not "
            "render an incomplete result as a complete membership list."
        )
    )
    truncation: list[str] = Field(
        default_factory=list, description="Which limits stopped the traversal."
    )
    limits: LimitsView
    depth_reached: int
    nodes_visited: int
    edges_read: int


class CycleView(BaseModel):
    """A membership cycle, reported as a finding rather than silently skipped."""

    members: list[str]
    representative_path: list[str] = Field(
        description="One concrete loop, first and last element equal."
    )


class DirectMemberView(BaseModel):
    principal: PrincipalSummary
    edge_kind: str
    edge_key: str
    host_key: str | None = None
    is_foreign_security_principal: bool = False
    first_observed_at: dt.datetime
    last_observed_at: dt.datetime
    last_observed_run_id: UUID


class EffectiveMemberView(BaseModel):
    principal: PrincipalSummary
    depth: int = Field(description="Hops from the queried group; 1 is a direct member.")
    path: list[str] = Field(
        description="Shortest chain of keys from the queried group to this principal."
    )
    path_principals: list[PrincipalSummary] = Field(
        default_factory=list,
        description=(
            "The principal at each key of path, in the same order, so a chain renders as "
            "names. Labelled from the traversal that produced the path: no extra lookup, "
            "and a key nobody has described is an unresolved summary, never a guessed name."
        ),
    )
    edge_kinds: list[str]
    via_foreign_security_principal: bool = False


class ListedPrincipalView(PrincipalSummary):
    """One row of the users or groups directory."""

    direct_member_count: int = Field(description="Principals directly inside this one.")
    direct_group_count: int = Field(description="Groups this principal is directly inside.")


class PrincipalListResponse(BaseModel):
    kind: Literal["users", "groups"]
    query: str | None = Field(
        default=None,
        description=(
            "The search term, if any: a case-insensitive substring of the SID, display name, "
            "account name, UPN or last known name."
        ),
    )
    items: list[ListedPrincipalView]
    page: PageInfo
    coverage: ListCoverageField = None


class MembershipPathView(BaseModel):
    nodes: list[str]
    principals: list[PrincipalSummary]
    edge_kinds: list[str]
    length: int


class DirectMembersResponse(BaseModel):
    group: PrincipalSummary
    items: list[DirectMemberView]
    page: PageInfo
    coverage: ListCoverageField = None


class DirectGroupsResponse(BaseModel):
    principal: PrincipalSummary
    items: list[DirectMemberView]
    page: PageInfo


class EffectiveMembersResponse(BaseModel):
    group: PrincipalSummary
    include: str
    items: list[EffectiveMemberView]
    page: PageInfo
    traversal: TraversalView
    cycles: list[CycleView] = Field(default_factory=list)


class EffectiveGroupsResponse(BaseModel):
    principal: PrincipalSummary
    items: list[EffectiveMemberView]
    page: PageInfo
    traversal: TraversalView
    cycles: list[CycleView] = Field(default_factory=list)


class MembershipPathsResponse(BaseModel):
    principal: PrincipalSummary
    group: PrincipalSummary
    is_member: bool = Field(
        description=(
            "True when at least one path exists. False with traversal.complete false means "
            "unknown, not 'no': the search was cut short before it could rule membership out."
        )
    )
    paths: list[MembershipPathView]
    traversal: TraversalView
    cycles: list[CycleView] = Field(default_factory=list)


# ----------------------------------------------------------------- endpoints


@router.get(
    "/principals",
    response_model=PrincipalListResponse,
    summary="The users or the groups ADG has observed, searchable by a part of a SID or name",
    responses={422: {"description": "The search term cannot be used; the message says why."}},
)
async def list_principals(
    session: Session,
    caller: CurrentPrincipal,
    kind: Annotated[
        Literal["users", "groups"],
        Query(
            description=(
                "users: user and managed service accounts. groups: domain and local groups."
            )
        ),
    ],
    q: SearchQuery = None,
    exclude_local: Annotated[
        bool,
        Query(
            description=(
                "groups: leave out machine-local groups, the ones that exist on one computer "
                "(BUILTIN\\Administrators on a file server). Active Directory groups of every "
                "scope stay, Domain Local included: that is a domain group's scope, not a "
                "local group."
            )
        ),
    ] = False,
    sort: SortQuery = None,
    limit: LimitQuery = None,
    cursor: CursorQuery = None,
) -> PrincipalListResponse:
    repository = MembershipRepository(session)
    kinds = _DIRECTORY_KINDS[kind]
    if exclude_local:
        kinds = tuple(k for k in kinds if k is not PrincipalKind.LOCAL_GROUP)
    term = search_term(q)
    page_size = normalize_limit(limit)
    request = ListRequest.build(
        PRINCIPALS,
        sort=sort,
        cursor=cursor,
        caller=caller,
        filters={"kind": kind, "exclude_local": exclude_local, "q": term},
    )
    page = await repository.list_principals(kinds, term=term, limit=page_size, request=request)
    return PrincipalListResponse(
        coverage=await list_coverage(session, caller),
        kind=kind,
        query=term,
        items=[_listed_view(item) for item in page.items],
        page=PageInfo(
            limit=page_size,
            has_more=page.has_more,
            next_cursor=None if page.next_key is None else request.cursor_for(page.next_key),
            total=await repository.count_principals(kinds, term=term),
        ),
    )


@router.get(
    "/principals/{identifier}",
    response_model=PrincipalDetail,
    summary="Look up a principal by SID or storage key",
    responses={
        404: {"description": "No principal and no membership edge names this key."},
        409: {"description": "A bare SID matched several host-scoped principals."},
    },
)
async def get_principal(
    identifier: IdentifierPath, session: Session, host: HostQuery = None
) -> PrincipalDetail:
    repository = MembershipRepository(session)
    key, record = await resolve_principal(repository, identifier, host)
    aliases = await repository.aliases_for(key) if record is not None else ()
    return _principal_detail(
        key,
        record,
        aliases,
        direct_member_count=await repository.count_direct(group_key=key),
        direct_group_count=await repository.count_direct(member_key=key),
    )


@router.get(
    "/groups/{identifier}/members",
    response_model=DirectMembersResponse,
    summary="Direct members of a group",
    responses={404: {"description": "Unknown group."}, 409: {"description": "Ambiguous SID."}},
)
async def group_members(
    identifier: IdentifierPath,
    session: Session,
    caller: CurrentPrincipal,
    host: HostQuery = None,
    sort: SortQuery = None,
    limit: LimitQuery = None,
    cursor: CursorQuery = None,
) -> DirectMembersResponse:
    repository = MembershipRepository(session)
    key, record = await resolve_principal(repository, identifier, host)
    page_size = normalize_limit(limit)
    request = ListRequest.build(
        GROUP_MEMBERS, sort=sort, cursor=cursor, caller=caller, path={"key": key}
    )
    page = await repository.direct_members(key, limit=page_size, request=request)
    return DirectMembersResponse(
        coverage=await list_coverage(session, caller),
        group=principal_summary(key, record),
        items=[_direct_view(item) for item in page.items],
        page=PageInfo(
            limit=page_size,
            has_more=page.has_more,
            next_cursor=None if page.next_key is None else request.cursor_for(page.next_key),
            total=await repository.count_direct(group_key=key),
        ),
    )


@router.get(
    "/groups/{identifier}/effective-members",
    response_model=EffectiveMembersResponse,
    summary="Every principal that is effectively a member, with the chain that puts it there",
    responses={404: {"description": "Unknown group."}, 409: {"description": "Ambiguous SID."}},
)
async def group_effective_members(
    identifier: IdentifierPath,
    session: Session,
    limits: TraversalBounds,
    caller: CurrentPrincipal,
    host: HostQuery = None,
    include: Annotated[
        MemberInclusion,
        Query(
            description=(
                "users: user and service accounts only. non_groups (default): everything "
                "that is not a known group, including SIDs ADG has not described — an "
                "orphaned SID inside a group is a finding, not noise. all: nested groups too."
            )
        ),
    ] = MemberInclusion.NON_GROUPS,
    sort: SortQuery = None,
    limit: LimitQuery = None,
    cursor: CursorQuery = None,
) -> EffectiveMembersResponse:
    repository = MembershipRepository(session, edge_fetch_limit=limits.max_edges + 1)
    key, record = await resolve_principal(repository, identifier, host)
    result = await GraphService(repository).effective_members(key, limits)

    matching = [node for node in result.nodes if node.matches(include)]
    labels = _traversal_labels(key, record, result)
    request = MemoryRequest.build(
        EFFECTIVE_MEMBERS,
        sort=sort,
        cursor=cursor,
        caller=caller,
        path={"key": key},
        filters={"include": include.value, **bounds_filters(limits)},
    )
    items, page = _effective_page(
        request,
        [_effective_view(node, labels) for node in matching],
        result,
        normalize_limit(limit),
    )
    return EffectiveMembersResponse(
        group=labels[key],
        include=include.value,
        items=items,
        page=page,
        traversal=_traversal_view(result, limits),
        cycles=[_cycle_view(cycle) for cycle in result.cycles],
    )


@router.get(
    "/principals/{identifier}/groups",
    response_model=DirectGroupsResponse | EffectiveGroupsResponse,
    summary="Groups containing a principal, directly or through nesting",
    responses={404: {"description": "Unknown principal."}, 409: {"description": "Ambiguous SID."}},
)
async def principal_groups(
    identifier: IdentifierPath,
    session: Session,
    caller: CurrentPrincipal,
    limits: TraversalBounds,
    host: HostQuery = None,
    scope: Annotated[
        str,
        Query(
            pattern="^(direct|effective)$",
            description=(
                "direct: only groups that name this principal in their own membership. "
                "effective: every group reached through nesting as well."
            ),
        ),
    ] = "direct",
    sort: SortQuery = None,
    limit: LimitQuery = None,
    cursor: CursorQuery = None,
) -> DirectGroupsResponse | EffectiveGroupsResponse:
    repository = MembershipRepository(session, edge_fetch_limit=limits.max_edges + 1)
    key, record = await resolve_principal(repository, identifier, host)

    if scope == "direct":
        page_size = normalize_limit(limit)
        request = ListRequest.build(
            PRINCIPAL_GROUPS, sort=sort, cursor=cursor, caller=caller, path={"key": key}
        )
        page = await repository.direct_groups(key, limit=page_size, request=request)
        return DirectGroupsResponse(
            principal=principal_summary(key, record),
            items=[_direct_view(item) for item in page.items],
            page=PageInfo(
                limit=page_size,
                has_more=page.has_more,
                next_cursor=(None if page.next_key is None else request.cursor_for(page.next_key)),
                total=await repository.count_direct(member_key=key),
            ),
        )

    result = await GraphService(repository).effective_groups(key, limits)
    labels = _traversal_labels(key, record, result)
    memory = MemoryRequest.build(
        EFFECTIVE_GROUPS,
        sort=sort,
        cursor=cursor,
        caller=caller,
        path={"key": key},
        filters={"scope": "effective", **bounds_filters(limits)},
    )
    items, page_info = _effective_page(
        memory,
        [_effective_view(node, labels) for node in result.nodes],
        result,
        normalize_limit(limit),
    )
    return EffectiveGroupsResponse(
        principal=labels[key],
        items=items,
        page=page_info,
        traversal=_traversal_view(result, limits),
        cycles=[_cycle_view(cycle) for cycle in result.cycles],
    )


@router.get(
    "/principals/{identifier}/membership-paths",
    response_model=MembershipPathsResponse,
    summary="Every chain of memberships that puts a principal inside a group",
    responses={
        404: {"description": "Unknown principal or group."},
        409: {"description": "Ambiguous SID."},
        422: {"description": "The principal and the group are the same node."},
    },
)
async def membership_paths(
    identifier: IdentifierPath,
    session: Session,
    limits: TraversalBounds,
    group: Annotated[
        str,
        Query(min_length=1, max_length=512, description="The group's SID or storage key."),
    ],
    host: HostQuery = None,
    group_host: HostQuery = None,
) -> MembershipPathsResponse:
    repository = MembershipRepository(session, edge_fetch_limit=limits.max_edges + 1)
    member_key, member_record = await resolve_principal(repository, identifier, host)
    group_key, group_record = await resolve_principal(repository, group, group_host)
    if member_key == group_key:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=(
                f"{member_key} is both the member and the group. An identity is not a "
                "member of itself; name two distinct identities."
            ),
        )

    result: PathResult = await GraphService(repository).membership_paths(
        member_key, group_key, limits
    )
    return MembershipPathsResponse(
        principal=principal_summary(member_key, member_record),
        group=principal_summary(group_key, group_record),
        is_member=result.is_member,
        paths=[_path_view(path, result) for path in result.paths],
        traversal=TraversalView(
            complete=result.complete,
            truncation=[reason.value for reason in result.truncation],
            limits=_limits_view(limits),
            depth_reached=max((path.length for path in result.paths), default=0),
            nodes_visited=len({node for path in result.paths for node in path.nodes}),
            edges_read=repository.edges_fetched,
        ),
        cycles=[_cycle_view(cycle) for cycle in result.cycles],
    )


# ------------------------------------------------------------------- helpers


async def resolve_principal(
    repository: MembershipRepository, identifier: str, host: str | None
) -> tuple[str, PrincipalRecord | None]:
    """Turn a URL identifier into a storage key, or fail with a precise reason.

    A key with no ``principals`` row is still valid when a membership edge names it: the
    edge was observed, and refusing to answer would hide a membership ADG genuinely holds.

    Public for the same reason :func:`principal_summary` is: the access endpoints take the
    identical identifier and must fail the identical way. A second implementation would be
    free to answer a 404 where this one answers a 409, and an ambiguous BUILTIN SID is
    precisely the case where the difference matters.
    """
    resolution = await repository.resolve(identifier, host)
    if resolution.record is not None:
        return resolution.record.principal_key, resolution.record
    if resolution.is_ambiguous:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "message": (
                    f"{identifier} names {len(resolution.candidates)} identities. A BUILTIN "
                    "SID is identical on every Windows computer, so it identifies a group "
                    "only together with its host. Re-request with ?host=, or use one of the "
                    "storage keys below."
                ),
                "candidates": [
                    {"key": candidate.principal_key, "host_key": candidate.host_key}
                    for candidate in resolution.candidates
                ],
            },
        )

    candidate = _candidate_key(identifier, host)
    if await repository.is_known(candidate):
        return candidate, None

    # Two different absences, and they call for two different sentences. An identifier that
    # *could* name a principal is simply not collected yet, and may be tomorrow. One that
    # could not — a bare value that is neither a SID nor a host-scoped key, and a storage
    # key is `SID` or `host|SID` — will never be collected, because no object can carry it.
    # Telling somebody who mistyped a SID that it "may not have been collected yet" sends
    # them to look at the collectors instead of at what they typed.
    if not _could_name_a_principal(identifier):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=(
                f"{identifier!r} is not a principal identifier. Give a SID "
                "(S-1-5-21-...), or a host-scoped storage key for a local group "
                "(fs01|S-1-5-32-544). Nothing can be stored under that value."
            ),
        )
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail=(
            f"Nothing is stored about {identifier!r}: no run has described it and no "
            "membership edge names it. It may simply not have been collected yet."
        ),
    )


def _could_name_a_principal(identifier: str) -> bool:
    """Whether any principal could ever carry this identifier as a key.

    A storage key is a SID, or ``host|SID`` for a local group — so both halves of the
    scoped form are checked rather than only the shape. ``fs01|not-a-sid`` is as impossible
    as ``not-a-sid``.
    """
    host, separator, tail = identifier.partition("|")
    if separator:
        return bool(host) and Sid.try_parse(tail) is not None
    return Sid.try_parse(identifier) is not None


def _candidate_key(identifier: str, host: str | None) -> str:
    """The storage key an identifier would have, canonicalizing the SID if it is one."""
    if "|" in identifier:
        return identifier
    sid = Sid.try_parse(identifier)
    value = sid.value if sid is not None else identifier
    return f"{host.casefold()}|{value}" if host else value


def principal_summary(key: str, record: PrincipalRecord | None) -> PrincipalSummary:
    """Render a principal, or the honest absence of one.

    Public because the resource endpoints render the trustee of a share ACE the same
    way. A second implementation would be free to drift into reporting an unresolved
    SID as a resolved principal with no name, which is a different claim entirely.
    """
    if record is None:
        host, sid = split_key(key)
        return PrincipalSummary(key=key, sid=sid, host_key=host, resolved=False)
    return PrincipalSummary(
        key=record.principal_key,
        sid=record.sid,
        host_key=record.host_key,
        kind=record.principal_kind.value,
        resolved=True,
        is_group=record.principal_kind in GROUP_KINDS,
        display_name=record.display_name,
        sam_account_name=record.sam_account_name,
        user_principal_name=record.user_principal_name,
        distinguished_name=record.distinguished_name,
        group_scope=record.group_scope,
        group_type=record.group_type,
        enabled=record.enabled,
        is_deleted=record.is_deleted,
        unresolved_reason=record.unresolved_reason,
        last_known_name=record.last_known_name,
    )


def _principal_detail(
    key: str,
    record: PrincipalRecord | None,
    aliases: tuple[AliasRecord, ...],
    *,
    direct_member_count: int,
    direct_group_count: int,
) -> PrincipalDetail:
    summary = principal_summary(key, record)
    return PrincipalDetail(
        **summary.model_dump(),
        domain_sid=record.domain_sid if record else None,
        first_observed_at=record.first_observed_at if record else None,
        first_observed_run_id=record.first_observed_run_id if record else None,
        last_observed_at=record.last_observed_at if record else None,
        last_observed_run_id=record.last_observed_run_id if record else None,
        aliases=[
            AliasView(
                alias_kind=alias.alias_kind,
                value=alias.value,
                first_observed_at=alias.first_observed_at,
                last_observed_at=alias.last_observed_at,
            )
            for alias in aliases
        ],
        direct_member_count=direct_member_count,
        direct_group_count=direct_group_count,
    )


_DIRECTORY_KINDS: dict[str, tuple[PrincipalKind, ...]] = {
    "users": (PrincipalKind.USER, PrincipalKind.MANAGED_SERVICE_ACCOUNT),
    "groups": tuple(sorted(GROUP_KINDS)),
}


def _listed_view(item: ListedPrincipal) -> ListedPrincipalView:
    return ListedPrincipalView(
        **principal_summary(item.record.principal_key, item.record).model_dump(),
        direct_member_count=item.direct_member_count,
        direct_group_count=item.direct_group_count,
    )


def _direct_view(item: DirectEdgeRecord) -> DirectMemberView:
    return DirectMemberView(
        principal=principal_summary(item.counterpart_key, item.counterpart),
        edge_kind=item.edge.kind.value,
        edge_key=item.edge.edge_key,
        host_key=item.edge.host_key,
        is_foreign_security_principal=item.edge.is_foreign_security_principal,
        first_observed_at=item.first_observed_at,
        last_observed_at=item.last_observed_at,
        last_observed_run_id=item.last_observed_run_id,
    )


def _node_summary(node: ResolvedNode) -> PrincipalSummary:
    summary = principal_summary(node.key, node.principal)
    if node.principal is None and node.reported_kind is not None:
        # The edge said what the member is even though nothing has described it. Reporting
        # that beats reporting nothing, as long as `resolved` still says it is second-hand.
        summary = summary.model_copy(
            update={"kind": node.reported_kind.value, "is_group": node.is_group}
        )
    return summary


def _traversal_labels(
    root_key: str, root: PrincipalRecord | None, result: EffectiveMembership
) -> dict[str, PrincipalSummary]:
    """Every node a traversal reached, plus its root, rendered once.

    A shortest path runs from the root through nodes the traversal itself reached, so this
    labels every key of every path on the page with the records the traversal already
    loaded: one batched read per traversal, not one per chain or per SID.
    """
    labels = {node.key: _node_summary(node) for node in result.nodes}
    labels[root_key] = principal_summary(root_key, root)
    return labels


def _effective_view(node: ResolvedNode, labels: dict[str, PrincipalSummary]) -> EffectiveMemberView:
    return EffectiveMemberView(
        principal=labels[node.key],
        depth=node.depth,
        path=list(node.path),
        path_principals=[labels.get(key) or principal_summary(key, None) for key in node.path],
        edge_kinds=[kind.value for kind in node.edge_kinds],
        via_foreign_security_principal=node.via_foreign_security_principal,
    )


def _path_view(path: MembershipPath, result: PathResult) -> MembershipPathView:
    return MembershipPathView(
        nodes=list(path.nodes),
        principals=[principal_summary(node, result.labels.get(node)) for node in path.nodes],
        edge_kinds=[kind.value for kind in path.edge_kinds],
        length=path.length,
    )


def _cycle_view(cycle: GraphCycle) -> CycleView:
    return CycleView(
        members=list(cycle.members), representative_path=list(cycle.representative_path)
    )


def _limits_view(limits: TraversalLimits) -> LimitsView:
    return LimitsView(
        max_depth=limits.max_depth,
        max_nodes=limits.max_nodes,
        max_edges=limits.max_edges,
        max_paths=limits.max_paths,
    )


def _traversal_view(result: EffectiveMembership, limits: TraversalLimits) -> TraversalView:
    return TraversalView(
        complete=result.complete,
        truncation=[reason.value for reason in result.truncation],
        limits=_limits_view(limits),
        depth_reached=result.depth_reached,
        nodes_visited=result.nodes_visited,
        edges_read=result.edges_read,
    )


_SID_PATTERN = re.compile(r"^S-1(-[0-9]{1,10})+$")


def _label(principal: PrincipalSummary) -> str:
    """The name a principal is shown under (display, account, UPN, last known, then the SID),
    case-folded for ordering. The SID is the last resort, so a label is never missing."""
    for name in (
        principal.display_name,
        principal.sam_account_name,
        principal.user_principal_name,
        principal.last_known_name,
        principal.sid,
    ):
        if name:
            return name.casefold()
    return principal.key.casefold()


def _sid_parts(principal: PrincipalSummary) -> tuple[int, ...] | None:
    if not _SID_PATTERN.fullmatch(principal.sid):
        return None
    return tuple(int(part) for part in principal.sid.split("-")[1:])


def _kind_rank(principal: PrincipalSummary) -> int | None:
    kinds = SORT_ORDERS["principal_kind"]
    return kinds.index(principal.kind) if principal.kind in kinds else None


def _effective_listing(id_: str, route: str) -> MemoryListing:
    """The effective-membership table (Group or Member, Hops, Shortest chain), sorted in
    memory over the bounded traversal result. The default is the traversal's own order."""
    never = "never missing"
    return MemoryListing(
        id=id_,
        route=route,
        key=lambda view: view.principal.key,
        default="depth",
        sorts={
            k.name: k
            for k in (
                memory_key(
                    "depth",
                    lambda v: v.depth,
                    column="depth (hops from the queried principal)",
                    missing=never,
                ),
                memory_key(
                    "principal",
                    lambda v: _label(v.principal),
                    column="display name, account name, UPN, last known name, SID",
                    missing=never + " (an undescribed principal sorts by its SID)",
                ),
                memory_key(
                    "sid",
                    lambda v: _sid_parts(v.principal),
                    column="sid",
                    missing="text that is not a well-formed SID sorts last",
                    order="numeric sub-authorities (S-1-5-21-...-512 before -1104)",
                ),
                memory_key(
                    "kind",
                    lambda v: _kind_rank(v.principal),
                    column="kind",
                    missing="a principal no run described (no kind) sorts last",
                    order=", ".join(SORT_ORDERS["principal_kind"])
                    + " (a label order, not a privilege order)",
                ),
                memory_key(
                    "chain",
                    lambda v: tuple(_label(p) for p in v.path_principals) or None,
                    column="path_principals (the shortest chain)",
                    missing="no chain sorts last",
                    order="the chain compared label by label from the queried principal; a "
                    "chain that is a prefix of another sorts first",
                ),
                memory_key(
                    "via_foreign_security_principal",
                    lambda v: v.via_foreign_security_principal,
                    column="via_foreign_security_principal",
                    missing=never,
                    order="false, true",
                ),
            )
        },
    )


EFFECTIVE_MEMBERS: Final = _effective_listing(
    "identity.effective_members", "/api/v1/groups/{identifier}/effective-members"
)
EFFECTIVE_GROUPS: Final = _effective_listing(
    "identity.effective_groups", "/api/v1/principals/{identifier}/groups"
)


def _effective_page(
    request: MemoryRequest,
    views: list[EffectiveMemberView],
    result: EffectiveMembership,
    limit: int,
) -> tuple[list[EffectiveMemberView], PageInfo]:
    """Order the complete bounded traversal result, then slice it (D-ADG-1, 4).

    A traversal that stopped at a limit is a lower bound on membership: its total is stated as
    one, and a sort other than the default is refused rather than presented as the order of
    the whole set.
    """
    truncation = ",".join(reason.value for reason in result.truncation)
    if truncation and not request.is_default:
        raise SortNotAvailable(
            "This traversal stopped at a limit, so the members it found are not the whole set "
            "and sorting them by another key would present a partial list as a complete "
            "ordering. Narrow the question, or raise a ceiling the response names.",
            reason="truncated",
            narrowing=["scope=direct", "include=users", "max_depth", "max_nodes", "max_edges"],
        )
    page = request.page(views, limit=limit, basis_note=truncation)
    return page.items, PageInfo(
        limit=limit,
        has_more=page.has_more,
        next_cursor=page.next_cursor,
        total=page.total,
        total_kind="lower_bound" if truncation else "exact",
        truncation=truncation or None,
    )
