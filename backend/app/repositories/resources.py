r"""Reading servers, shares, directories, and raw ACLs of both layers out of PostgreSQL.

Like :mod:`app.repositories.membership`, this turns rows into small typed records and does
nothing else: no permission logic, no interpretation of a mask, no notion of effective
access. What it returns is what a collector observed.

Three choices here are worth stating, because each is a claim about honesty rather than
about performance:

* **A missing parent is reported, not hidden.** A share whose server no run has described,
  and an ACE whose share was never observed, both come back with the parent as ``None``.
  There are no foreign keys to make those cases impossible, because they are real: a
  partial scan reads what it can reach. Dropping such a row from a listing would quietly
  shrink the estate.
* **Derived values are derived.** ``\\server\share``, hidden state, and "is this an
  administrative share" are computed from :class:`app.domain.SmbShare`, never read from a
  column, so a stored copy cannot disagree with the identity it was derived from.
* **An ACL is returned in ACL order.** The order a DACL is written in is what makes a
  Deny evaluable, so ``order_index`` leads the sort and paging is by offset. Keyset paging
  would need a unique monotonic key and would force the rows into ``ace_key`` order, which
  is alphabetical and means nothing. An ACL is tens of entries at most; the trade the
  membership listings make does not apply.

The NTFS side adds one more, and it is the reason this phase exists at all:

* **The share layer and the file-system layer never merge here.** A share ACL and the NTFS
  ACL of that share's root are returned by different methods, as different record types,
  and nothing in this module intersects them. Access over SMB is limited by both, local
  access bypasses the share layer entirely, and an auditor who cannot see the two
  separately cannot tell which one is doing the limiting.

Every read here runs against the ``current_*`` sources in :mod:`app.models.current` rather
than the base tables, so a share, directory or entry that a successful authoritative
reconciliation proved gone is out of the raw ACL, out of the inventory and out of the access
answer, while its row and its whole timeline stay stored for the point-in-time reader. That
is a filter on *presence*, not on parentage: a share whose server was never described is
still current and is still reported with a ``None`` parent, exactly as above. See
``docs/architecture/current-state-presence.md``.
"""

from __future__ import annotations

import dataclasses
import datetime as dt
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from typing import Any, Final, TypeVar
from uuid import UUID

import sqlalchemy as sa
from sqlalchemy import CompoundSelect, RowMapping, Select, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain import (
    AceFlag,
    AceSource,
    AceType,
    AclAceFacts,
    AclBoundaryReason,
    DomainValidationError,
    LocalPath,
    NormalizedAcl,
    ResourceKind,
    SharePermission,
    ShareType,
    Sid,
    SmbShare,
    UncPath,
    boundary_reason_for,
    inherited_child_acl_hash,
    normalize_acl,
    parse_local_path,
    parse_unc_path,
)
from app.listing import (
    SORT_ORDERS,
    Listing,
    ListRequest,
    Part,
    count_rows,
    fetch_page,
    numeric_sid,
    order_by,
    rank,
    sort_key,
    substring,
    text_ci,
)
from app.models.current import (
    current_ntfs_aces,
    current_ntfs_resources,
    current_principals,
    current_servers,
    current_smb_share_aces,
    current_smb_shares,
)
from app.models.schema import ReferenceKind, principal_references
from app.repositories.membership import (
    DEFAULT_PAGE_SIZE,
    MAX_PAGE_SIZE,
    Page,
    RowLike,
    principal_label,
)
from app.repositories.search import resource_path_predicate, share_match_predicates

__all__ = [
    "DIRECTORIES",
    "MAX_ACL_FETCH",
    "RESOURCE_ACL",
    "ROOT_ACL",
    "SERVERS",
    "SERVER_SHARES",
    "SHARES",
    "SHARE_ACL",
    "TRUSTEE_SHARES",
    "UNCOMPARED_BOUNDARY_REASONS",
    "CandidateScope",
    "NtfsAceRecord",
    "NtfsAclRecomputation",
    "NtfsBoundaryVerification",
    "NtfsResourceRecord",
    "ResourceRepository",
    "ServerRecord",
    "ShareAceRecord",
    "ShareRecord",
    "ShareReferenceRecord",
    "ntfs_ace_record",
    "ntfs_resource_record",
    "server_record",
    "share_ace_record",
    "share_record",
]


# ------------------------------------------------------------------- sort declarations

_NEVER = "never missing (NOT NULL)"
_V = current_servers.c
_H = current_smb_shares.c
_SHARE_COUNT = (
    select(func.count())
    .select_from(current_smb_shares)
    .where(current_smb_shares.c.server_key == current_servers.c.server_key)
    .scalar_subquery()
)


def _server_search(term: str | None) -> list[Any]:
    """``q`` over a server's key, name, DNS and NetBIOS names and operating system."""
    if not term:
        return []
    return [
        substring(
            term, _V.server_key, _V.name, _V.dns_host_name, _V.netbios_name, _V.operating_system
        )
    ]


def _share_search(term: str | None) -> list[Any]:
    """``q`` over a share's name, UNC path, description and local path."""
    if not term:
        return []
    unc = sa.func.concat("\\\\", _H.server_key, "\\", _H.name)
    return [substring(term, _H.name, unc, _H.description, _H.local_path)]


def _keys(*keys: Any) -> dict[str, Any]:
    return {key.name: key for key in keys}


SERVERS: Final = Listing(
    id="resources.servers",
    route="/api/v1/servers",
    key=_V.server_key,
    key_name="server_key",
    default="server_key",
    sorts=_keys(
        sort_key(
            "server_key", _V.server_key, "text", column="server_key", missing=_NEVER, nullable=False
        ),
        sort_key("name", text_ci(_V.name), "text", column="name", missing=_NEVER, nullable=False),
        sort_key(
            "dns_host_name",
            text_ci(_V.dns_host_name),
            "text",
            column="dns_host_name",
            missing="not reported sorts last",
        ),
        sort_key(
            "netbios_name",
            text_ci(_V.netbios_name),
            "text",
            column="netbios_name",
            missing="not reported sorts last",
        ),
        sort_key(
            "computer_sid",
            numeric_sid(_V.computer_sid),
            "array",
            column="computer_sid",
            missing="not reported or not a well-formed SID sorts last",
            order="numeric sub-authorities",
        ),
        sort_key(
            "domain_sid",
            numeric_sid(_V.domain_sid),
            "array",
            column="domain_sid",
            missing="not reported or not a well-formed SID sorts last",
            order="numeric sub-authorities",
        ),
        sort_key(
            "is_domain_member",
            _V.is_domain_member,
            "bool",
            column="is_domain_member",
            missing="not established (null) sorts last",
            order="false, true",
        ),
        sort_key(
            "operating_system",
            text_ci(_V.operating_system),
            "text",
            column="operating_system",
            missing="not reported sorts last",
        ),
        sort_key(
            "share_count",
            _SHARE_COUNT,
            "int",
            column="(count of smb_shares of the server)",
            missing=_NEVER,
            nullable=False,
        ),
    ),
)


def _share_sorts(share_key: Any, server: Any) -> dict[str, Any]:
    """The share columns, over ``current_smb_shares``. ``share_key`` and ``server`` come from the
    listing's own scope, so a share ACL recorded for a share nobody described still has them."""
    name = _H.name
    upper = sa.func.upper(name)
    return _keys(
        sort_key(
            "share",
            share_key,
            "text",
            column="share_key",
            missing=_NEVER,
            nullable=False,
            order="server, then share name",
        ),
        sort_key("server", server, "text", column="server_key", missing=_NEVER, nullable=False),
        sort_key(
            "name",
            text_ci(name),
            "text",
            column="name",
            missing="a share no run described sorts last",
        ),
        sort_key(
            "share_type",
            rank(_H.share_type, SORT_ORDERS["share_type"]),
            "int",
            column="share_type",
            missing="a share no run described sorts last",
            order=", ".join(SORT_ORDERS["share_type"]),
        ),
        sort_key(
            "local_path",
            text_ci(_H.local_path),
            "text",
            column="local_path",
            missing="not reported sorts last",
        ),
        sort_key(
            "description",
            text_ci(_H.description),
            "text",
            column="description",
            missing="not reported sorts last",
        ),
        sort_key(
            "concurrent_user_limit",
            _H.concurrent_user_limit,
            "int",
            column="concurrent_user_limit",
            missing="not reported sorts last",
        ),
        sort_key(
            "caching_mode",
            text_ci(_H.caching_mode),
            "text",
            column="caching_mode",
            missing="not reported sorts last",
        ),
        sort_key(
            "is_special",
            _H.is_special,
            "bool",
            column="is_special",
            missing="not reported (null) sorts last",
            order="false, true",
        ),
        sort_key(
            "is_hidden",
            sa.case((name.is_(None), None), else_=sa.func.right(name, 1) == "$"),
            "bool",
            column="name",
            missing="a share no run described sorts last",
            order="false, true",
            sql="right(name, 1) = '$'",
        ),
        sort_key(
            "is_administrative",
            sa.case(
                (name.is_(None), None),
                else_=sa.or_(upper.in_(["ADMIN$", "IPC$"]), upper.op("~")(r"^[A-Z]\$$")),
            ),
            "bool",
            column="name",
            missing="a share no run described sorts last",
            order="false, true",
            sql="upper(name) IN ('ADMIN$','IPC$') OR upper(name) ~ '^[A-Z]\\$$'",
        ),
        sort_key(
            "carries_file_permissions",
            sa.case((_H.share_type.is_(None), None), else_=_H.share_type == "disk"),
            "bool",
            column="share_type",
            missing="a share no run described sorts last",
            order="false, true",
            sql="share_type = 'disk'",
        ),
    )


SERVER_SHARES: Final = Listing(
    id="resources.server_shares",
    route="/api/v1/servers/{server}/shares",
    key=_H.share_key,
    key_name="share_key",
    default="share",
    sorts=_share_sorts(_H.share_key, _H.server_key),
)


def _all_share_sorts() -> dict[str, Any]:
    """The columns of ``ShareSummary``, named as the row names them (``key``, ``server_key``,
    ``unc_path`` ...), over the current shares of every server."""
    renamed = {"share": "key", "server": "server_key"}
    sorts = {
        renamed.get(name, name): (
            dataclasses.replace(key, name=renamed[name]) if name in renamed else key
        )
        for name, key in _share_sorts(_H.share_key, _H.server_key).items()
    }
    sorts["unc_path"] = sort_key(
        "unc_path",
        text_ci(sa.func.concat("\\\\", _H.server_key, "\\", _H.name)),
        "text",
        column="server_key, name",
        missing=_NEVER,
        nullable=False,
        sql="lower(\\\\ || server_key || \\ || name)",
    )
    return sorts


SHARES: Final = Listing(
    id="resources.shares",
    route="/api/v1/shares",
    key=_H.share_key,
    key_name="share_key",
    default="key",
    note="Rows are the current shares of every server, the population /search searches.",
    sorts=_all_share_sorts(),
)


#: Every share that has an ACE, described or not: an orphaned ACL is evidence, so the list is
#: built from the ACEs and the share row is joined in when one exists.
_ACL_SHARES: Final = select(current_smb_share_aces.c.share_key).distinct().subquery("acl_shares")
TRUSTEE_SHARES: Final = Listing(
    id="resources.trustee_shares",
    route="/api/v1/principals/{trustee}/shares",
    key=_ACL_SHARES.c.share_key,
    key_name="share_key",
    default="share",
    note="Rows are shares; the entries inside each share keep the canonical ACE order.",
    sorts=_share_sorts(
        _ACL_SHARES.c.share_key, sa.func.split_part(_ACL_SHARES.c.share_key, "|", 1)
    ),
)


#: The candidates behind "what can this principal reach", ordered by name in SQL. Their other
#: columns (access, rights, certainty, layer) need the engine: see ``MemoryListing`` in the API.
_CANDIDATE: Final = sa.column("candidate_key", sa.Text())
ACCESS_RESOURCES: Final = Listing(
    id="access.principal_resources",
    route="/api/v1/access/principals/{identifier}/resources",
    key=_CANDIDATE,
    key_name="candidate_key",
    default="resource",
    note="Rows are candidates (directories whose ACL names the token, plus NULL DACLs).",
    sorts=_keys(
        sort_key(
            "resource",
            _CANDIDATE,
            "text",
            column="resource_key",
            missing=_NEVER,
            nullable=False,
            order="the directory's comparison key (its case-folded UNC path)",
        )
    ),
)
ACCESS_SHARES: Final = Listing(
    id="access.principal_shares",
    route="/api/v1/access/principals/{identifier}/shares",
    key=_CANDIDATE,
    key_name="candidate_key",
    default="share",
    note="Rows are candidates (shares whose ACL names the token).",
    # The columns a row shows (key, server, name); the share's other columns are on /shares.
    sorts={
        name: key
        for name, key in _share_sorts(_CANDIDATE, sa.func.split_part(_CANDIDATE, "|", 1)).items()
        if name in {"share", "server", "name"}
    },
)


def _trustee_sorts(table: Any) -> list[Any]:
    """Sorts shared by every ACE list: position, type, trustee and the observation times."""
    c = table.c
    return [
        sort_key(
            "order_index",
            c.order_index,
            "int",
            column="order_index",
            missing="a source that reported no position sorts last",
            order="canonical ACE order",
        ),
        sort_key(
            "ace_type",
            rank(c.ace_type, SORT_ORDERS["ace_type"]),
            "int",
            column="ace_type",
            missing=_NEVER,
            nullable=False,
            order=", ".join(SORT_ORDERS["ace_type"])
            + " (the canonical evaluation order, not a severity)",
        ),
        sort_key(
            "trustee",
            principal_label(c.trustee_sid),
            "text",
            column="trustee's display name, account name, UPN, last known name, else SID",
            missing=_NEVER + " (an undescribed trustee sorts by its SID)",
            nullable=False,
        ),
        sort_key(
            "trustee_sid",
            numeric_sid(c.trustee_sid),
            "array",
            column="trustee_sid",
            missing="not a well-formed SID sorts last",
            order="numeric sub-authorities",
        ),
        sort_key(
            "first_observed_at",
            c.first_observed_at,
            "timestamp",
            column="first_observed_at",
            missing=_NEVER,
            nullable=False,
        ),
        sort_key(
            "last_observed_at",
            c.last_observed_at,
            "timestamp",
            column="last_observed_at",
            missing=_NEVER,
            nullable=False,
        ),
    ]


_S = current_smb_share_aces.c
SHARE_ACL: Final = Listing(
    id="resources.share_acl",
    route="/api/v1/shares/{share}/acl",
    key=_S.ace_key,
    key_name="ace_key",
    default="order_index",
    sorts=_keys(
        *_trustee_sorts(current_smb_share_aces),
        sort_key(
            "right",
            sa.case((_S.permission.is_not(None), 0), else_=1),
            "int",
            column="permission, access_mask",
            missing=_NEVER,
            nullable=False,
            order="levels (read, change, full) before masks; masks by numeric value",
            then=(
                Part(
                    sa.type_coerce(
                        sa.func.coalesce(
                            rank(_S.permission, SORT_ORDERS["share_permission"]),
                            sa.cast(_S.access_mask, sa.BigInteger),
                        ),
                        sa.BigInteger(),
                    ),
                    nullable=False,
                ),
            ),
        ),
        sort_key(
            "access_mask",
            _S.access_mask,
            "int",
            column="access_mask",
            missing="an ACE reported as a level has no mask and sorts last",
        ),
        sort_key(
            "permission",
            rank(_S.permission, SORT_ORDERS["share_permission"]),
            "int",
            column="permission",
            missing="an ACE reported as a mask has no level and sorts last",
            order=", ".join(SORT_ORDERS["share_permission"]),
        ),
    ),
)


def _ntfs_acl(id_: str, route: str) -> Listing:
    c = current_ntfs_aces.c
    return Listing(
        id=id_,
        route=route,
        key=c.ace_key,
        key_name="ace_key",
        default="order_index",
        sorts=_keys(
            *_trustee_sorts(current_ntfs_aces),
            sort_key(
                "access_mask",
                c.access_mask,
                "int",
                column="access_mask",
                missing=_NEVER,
                nullable=False,
            ),
            sort_key(
                "rights",
                c.access_mask,
                "int",
                column="access_mask",
                missing=_NEVER,
                nullable=False,
                order="numeric access mask (the named rights render it); deterministic only",
            ),
            sort_key(
                "ace_flags", c.ace_flags, "int", column="ace_flags", missing=_NEVER, nullable=False
            ),
            sort_key(
                "source",
                rank(c.source, SORT_ORDERS["ace_source"]),
                "int",
                column="source",
                missing=_NEVER,
                nullable=False,
                order=", ".join(SORT_ORDERS["ace_source"]),
            ),
            sort_key(
                "inherited_from",
                text_ci(c.inherited_from),
                "text",
                column="inherited_from",
                missing="explicit entries and unnamed origins sort last",
            ),
            sort_key(
                "is_inheritable",
                (c.ace_flags.op("&")(3)) != 0,
                "bool",
                column="ace_flags",
                missing=_NEVER,
                nullable=False,
                order="false, true",
                sql="(ace_flags & 3) <> 0",
            ),
            sort_key(
                "applies_to_this_object",
                (c.ace_flags.op("&")(8)) == 0,
                "bool",
                column="ace_flags",
                missing=_NEVER,
                nullable=False,
                order="false, true",
                sql="(ace_flags & 8) = 0",
            ),
        ),
    )


ROOT_ACL: Final = _ntfs_acl("resources.root_acl", "/api/v1/shares/{share}/root-acl")
RESOURCE_ACL: Final = _ntfs_acl("resources.resource_acl", "/api/v1/resources/{resource}/acl")


_R = current_ntfs_resources.c
_SHARE_ROOT_PATH = r"^\\\\[^\\]+\\[^\\]+$"


def _is_share_root_sql() -> Any:
    r"""``\\server\share`` and nothing beneath it, read off the stored path as the API does.

    shortcut: this reads the stored ``path`` text. ``is_share_root`` in the response is parsed
    from the same text, so the two agree for every path ingestion writes (canonical, no
    trailing separator); upgrade to a stored column only if a non-canonical path is ever stored.
    """
    return _R.path.op("~")(_SHARE_ROOT_PATH)


def _directory_sorts() -> dict[str, Any]:
    """Every data-bearing scalar column of ``NtfsResourceSummary`` (``current_ntfs_resources``)."""
    root = _is_share_root_sql()
    return _keys(
        sort_key("path", text_ci(_R.path), "text", column="path", missing=_NEVER, nullable=False),
        sort_key(
            "key",
            _R.resource_key,
            "text",
            column="resource_key",
            missing=_NEVER,
            nullable=False,
            order="the case-folded canonical UNC path",
        ),
        sort_key(
            "server_key", _R.server_key, "text", column="server_key", missing=_NEVER, nullable=False
        ),
        sort_key(
            "share_key", _R.share_key, "text", column="share_key", missing=_NEVER, nullable=False
        ),
        sort_key(
            "local_path",
            text_ci(_R.local_path),
            "text",
            column="local_path",
            missing="not reported sorts last",
        ),
        sort_key(
            "is_share_root",
            root,
            "bool",
            column="path",
            missing=_NEVER,
            nullable=False,
            order="false, true",
            sql=f"path ~ '{_SHARE_ROOT_PATH}'",
        ),
        sort_key(
            "depth_from_share_root",
            _R.depth_from_share_root,
            "int",
            column="depth_from_share_root",
            missing="not reported sorts last",
        ),
        sort_key(
            "owner_sid",
            numeric_sid(_R.owner_sid),
            "array",
            column="owner_sid",
            missing="not reported or not a well-formed SID sorts last",
            order="numeric sub-authorities",
        ),
        sort_key(
            "group_sid",
            numeric_sid(_R.group_sid),
            "array",
            column="group_sid",
            missing="not reported or not a well-formed SID sorts last",
            order="numeric sub-authorities",
        ),
        sort_key(
            "dacl_present",
            _R.dacl_present,
            "bool",
            column="dacl_present",
            missing=_NEVER,
            nullable=False,
            order="false, true",
        ),
        sort_key(
            "dacl_protected",
            _R.dacl_protected,
            "bool",
            column="dacl_protected",
            missing=_NEVER,
            nullable=False,
            order="false, true",
        ),
        sort_key(
            "inheritance_enabled",
            _R.inheritance_enabled,
            "bool",
            column="inheritance_enabled",
            missing=_NEVER,
            nullable=False,
            order="false, true",
        ),
        sort_key(
            "is_acl_boundary",
            _R.is_acl_boundary,
            "bool",
            column="is_acl_boundary",
            missing=_NEVER,
            nullable=False,
            order="false, true",
        ),
        sort_key(
            "grants_everyone_full_access",
            # a CASE: a bare ``NOT col`` loses its parentheses inside the cursor's comparison
            sa.case((_R.dacl_present, False), else_=True),
            "bool",
            column="dacl_present",
            missing=_NEVER,
            nullable=False,
            order="false, true",
            sql="NOT dacl_present",
        ),
        sort_key(
            "denies_everyone",
            sa.and_(_R.dacl_present, _R.ace_count == 0),
            "bool",
            column="dacl_present, ace_count",
            missing=_NEVER,
            nullable=False,
            order="false, true",
            sql="dacl_present AND ace_count = 0",
        ),
        sort_key(
            "declared_ace_count",
            _R.ace_count,
            "int",
            column="ace_count",
            missing=_NEVER,
            nullable=False,
        ),
        sort_key(
            "resource_kind",
            _R.resource_kind,
            "text",
            column="resource_kind",
            missing=_NEVER,
            nullable=False,
            order="directory, file",
        ),
        sort_key(
            "parent_path",
            text_ci(sa.case((root, None), else_=sa.func.regexp_replace(_R.path, r"\\[^\\]+$", ""))),
            "text",
            column="path",
            missing="a share root has no parent and sorts last",
            sql="lower(parent of path; NULL at a share root)",
        ),
        sort_key(
            "boundary_reason",
            _R.boundary_reason,
            "text",
            column="boundary_reason",
            missing="no reason (carrying exactly what it inherited) sorts last",
            order="alphabetical by the reason token (not a severity)",
        ),
    )


DIRECTORIES: Final = Listing(
    id="resources.directories",
    route="/api/v1/directories",
    key=_R.resource_key,
    key_name="resource_key",
    default="path",
    note="Rows are the current NTFS resource rows, the population /search searches.",
    sorts=_directory_sorts(),
)


def _ace_base(table: Any, scope: Any) -> Select[Any]:
    """One ACL's rows: the ACE columns only, with the principal joined in to sort on its name."""
    return (
        select(*table.c)
        .select_from(
            table.outerjoin(
                current_principals, current_principals.c.principal_key == table.c.trustee_key
            )
        )
        .where(scope)
    )


ItemT = TypeVar("ItemT")

MAX_ACL_FETCH = 4096
"""Entries read for one ACL when the whole ACL is wanted, as it is for an access check.

Matches :data:`app.access_engine.MAX_ACL_ENTRIES` — the evaluator's own ceiling — and is
restated here rather than imported so that the persistence layer keeps no dependency on the
authorization engine. A test pins the two equal; drifting apart would mean the database
hands the evaluator less than it is willing to evaluate, and nothing would say so.
"""


@dataclass(frozen=True, slots=True)
class ServerRecord:
    """A stored server, with the provenance that justifies it."""

    server_key: str
    name: str
    dns_host_name: str | None
    netbios_name: str | None
    computer_sid: str | None
    domain_sid: str | None
    is_domain_member: bool | None
    operating_system: str | None
    source_key: str
    first_observed_at: dt.datetime
    first_observed_run_id: UUID
    last_observed_at: dt.datetime
    last_observed_run_id: UUID
    share_count: int = 0


@dataclass(frozen=True, slots=True)
class ShareRecord:
    """A stored share. Everything positional about it is derived, not stored."""

    share_key: str
    server_key: str
    name: str
    local_path: str | None
    share_type: ShareType
    description: str | None
    concurrent_user_limit: int | None
    caching_mode: str | None
    is_special: bool | None
    source_key: str
    first_observed_at: dt.datetime
    first_observed_run_id: UUID
    last_observed_at: dt.datetime
    last_observed_run_id: UUID

    @property
    def _domain(self) -> SmbShare:
        path: LocalPath | None = parse_local_path(self.local_path) if self.local_path else None
        return SmbShare(
            server_key=self.server_key,
            name=self.name,
            local_path=path,
            share_type=self.share_type,
            description=self.description,
            concurrent_user_limit=self.concurrent_user_limit,
        )

    @property
    def unc_path(self) -> UncPath:
        return self._domain.unc_path

    @property
    def is_hidden(self) -> bool:
        return self._domain.is_hidden

    @property
    def is_administrative(self) -> bool:
        return self._domain.is_administrative

    @property
    def carries_file_permissions(self) -> bool:
        return self._domain.carries_file_permissions


@dataclass(frozen=True, slots=True)
class ShareAceRecord:
    """One share-level ACE, exactly as a collector read it.

    ``access_mask`` and ``permission`` are never both present: a source reports one form or
    the other, and converting between them here would invent precision. ``right_token`` is
    whichever one was reported, rendered.
    """

    ace_key: str
    share_key: str
    trustee_sid: str
    trustee_key: str
    ace_type: AceType
    access_mask: int | None
    permission: SharePermission | None
    right_token: str
    order_index: int | None
    source_key: str
    first_observed_at: dt.datetime
    first_observed_run_id: UUID
    last_observed_at: dt.datetime
    last_observed_run_id: UUID


@dataclass(frozen=True, slots=True)
class ShareReferenceRecord:
    """One share that names a trustee, with the entries that name it.

    ``share`` is ``None`` when ACEs exist for a share no run has described. That is an
    orphaned ACL rather than an error, and it is exactly the sort of thing a scan of one
    server's ACLs produces before a scan of its share list has run.
    """

    share_key: str
    share: ShareRecord | None
    aces: tuple[ShareAceRecord, ...]


@dataclass(frozen=True, slots=True)
class NtfsResourceRecord:
    """A directory whose NTFS descriptor has been read, with its descriptor-level facts.

    ``ace_count`` is what the descriptor said, which is not necessarily how many
    :class:`NtfsAceRecord` rows exist for the path. The two are reported separately on
    purpose: a shortfall means entries were read and never stored, and reconciling them
    here by returning whichever is smaller would hide it.
    """

    resource_key: str
    path: str
    server_key: str
    share_key: str
    local_path: str | None
    owner_sid: str | None
    group_sid: str | None
    dacl_present: bool
    dacl_protected: bool
    inheritance_enabled: bool
    is_acl_boundary: bool
    ace_count: int
    depth_from_share_root: int | None
    resource_kind: ResourceKind
    boundary_reason: AclBoundaryReason | None
    acl_hash: str | None
    parent_acl_hash: str | None
    source_key: str
    first_observed_at: dt.datetime
    first_observed_run_id: UUID
    last_observed_at: dt.datetime
    last_observed_run_id: UUID

    @property
    def unc_path(self) -> UncPath:
        return parse_unc_path(self.path)

    @property
    def is_share_root(self) -> bool:
        """Derived from the path, never stored: the two could otherwise disagree."""
        return self.unc_path.is_share_root

    @property
    def parent_key(self) -> str | None:
        """The containing directory's storage key, or ``None`` at a share root.

        Derived from the path rather than stored beside it (ADR-0007). A parent column
        would be a second copy of something the path already states, and on the one link
        an auditor follows to ask *where* permissions changed, a copy that can disagree
        with the identity it describes is the last thing worth having.
        """
        parent = self.unc_path.parent
        return None if parent is None else parent.comparison_key

    @property
    def is_container(self) -> bool:
        """Whether children inherit through the container projection rather than the object one."""
        return self.resource_kind is ResourceKind.DIRECTORY

    @property
    def grants_everyone_full_access(self) -> bool:
        """A NULL DACL. Always a finding, and the opposite of an empty one."""
        return not self.dacl_present

    @property
    def denies_everyone(self) -> bool:
        """A present but empty DACL. Nobody has access through it; the owner still has
        implicit control rights, which is why ``owner_sid`` is reported beside it."""
        return self.dacl_present and self.ace_count == 0


@dataclass(frozen=True, slots=True)
class NtfsAceRecord:
    """One NTFS ACE, exactly as the descriptor stored it.

    The inheritance and propagation views below read the raw ``ace_flags`` byte through
    :class:`app.domain.AceFlag` rather than being stored as columns, so a bit Windows
    defines later survives a round trip even though no property here names it.
    """

    ace_key: str
    resource_key: str
    trustee_sid: str
    trustee_key: str
    ace_type: AceType
    access_mask: int
    ace_flags: int
    source: AceSource
    inherited_from: str | None
    order_index: int | None
    source_key: str
    first_observed_at: dt.datetime
    first_observed_run_id: UUID
    last_observed_at: dt.datetime
    last_observed_run_id: UUID

    @property
    def flags(self) -> AceFlag:
        return AceFlag(self.ace_flags)

    @property
    def is_inherited(self) -> bool:
        return self.source is AceSource.INHERITED

    @property
    def is_inheritable(self) -> bool:
        return bool(self.flags & (AceFlag.OBJECT_INHERIT | AceFlag.CONTAINER_INHERIT))

    @property
    def applies_to_this_object(self) -> bool:
        """False for an INHERIT_ONLY entry, which grants nothing on the folder holding it.

        Reported because an ACL viewer that shows such an entry as a grant on this folder
        is reporting access that does not exist here.
        """
        return not (self.flags & AceFlag.INHERIT_ONLY)

    @property
    def acl_facts(self) -> AclAceFacts:
        """What this entry contributes to the normalized ACL (:mod:`app.domain.acl_hash`)."""
        return AclAceFacts(
            trustee_sid=self.trustee_sid,
            ace_type=self.ace_type,
            access_mask=self.access_mask,
            ace_flags=self.ace_flags,
            order_index=self.order_index,
        )


@dataclass(frozen=True, slots=True)
class NtfsAclRecomputation:
    """The digest the server derives from the ACEs it actually holds, next to the reported one.

    Both are reported because a disagreement is information. The collector hashed the DACL
    it read in one piece; the server hashes what arrived. They differ when entries were
    lost in transit, when a batch was rejected, or when two collectors describe one path
    differently — each of which is a coverage gap, and none of which should be settled by
    the server quietly preferring one number.
    """

    reported: str | None
    normalized: NormalizedAcl
    stored_ace_count: int
    declared_ace_count: int
    hashed_entries: tuple[AclAceFacts, ...] = ()
    """Exactly the entries the document was built from, which is not always every stored
    row: a NULL DACL carries none by definition, so rows surviving from a run that read a
    real DACL are excluded here and still counted in ``stored_ace_count``. Kept because the
    boundary projection has to run over the same entries the digest was taken over, and
    re-reading them would let the two drift."""

    @property
    def computed(self) -> str:
        return self.normalized.digest

    @property
    def agrees(self) -> bool | None:
        """``None`` when the collector reported no hash — unknown, not a disagreement."""
        return None if self.reported is None else self.reported == self.computed

    @property
    def ace_count_agrees(self) -> bool:
        return self.stored_ace_count == self.declared_ace_count


#: Reasons that mean the collector never made the comparison, rather than making it and
#: finding a difference. A run that started below a share root, or could not read the
#: parent, reports a boundary because unknown must not read as unchanged — so there is no
#: verdict of the collector's to agree or disagree with, and ``agrees`` stays ``None``.
UNCOMPARED_BOUNDARY_REASONS: frozenset[AclBoundaryReason] = frozenset(
    {
        AclBoundaryReason.SHARE_ROOT,
        AclBoundaryReason.SCAN_ROOT,
        AclBoundaryReason.PARENT_UNREADABLE,
        AclBoundaryReason.PARENT_NULL_DACL,
    }
)

#: Reasons the server can reach without the parent's entries at all.
_SETTLED_WITHOUT_A_PARENT: frozenset[AclBoundaryReason] = frozenset(
    {
        AclBoundaryReason.PROTECTED_DACL,
        AclBoundaryReason.NULL_DACL,
        AclBoundaryReason.SHARE_ROOT,
    }
)


@dataclass(frozen=True, slots=True)
class NtfsBoundaryVerification:
    """The boundary verdict the collector claimed, beside the one the server can derive.

    Phase 3A stored ``is_acl_boundary`` unread: a share-root collector set it ``true``
    because a root has no comparable parent, and nothing checked it. A tree walk claims it
    for directories that *do* have a parent, and a wrong claim is expensive in one
    direction — a boundary reported ``false`` tells the next scan it may stop looking, and
    every permission change beneath it is silently dropped.

    So the server redoes the arithmetic from what it holds: it takes the parent's stored
    ACEs, projects them onto a child of this kind (:mod:`app.domain.inheritance`), and
    compares that digest with this resource's own. Neither number overrides the other. They
    disagree when the parent changed between the two readings, when the collector's
    projection is wrong, or when entries were lost in transit — three different findings
    that picking a winner would flatten into silence.

    **What is comparable, and what is merely unknown.** A protected DACL and a NULL DACL
    settle the question from this row alone. Everything else needs the parent's entries,
    and a parent no run has read makes the comparison impossible rather than negative:
    :attr:`comparable` is then ``false`` and :attr:`computed` is ``None``. And when the
    collector's own reason is one of :data:`UNCOMPARED_BOUNDARY_REASONS` it never claimed a
    comparison, so :attr:`agrees` is ``None`` even where the server can now make one — the
    server simply knows more than the collector did, which is not the collector being wrong.
    """

    resource_key: str
    parent_key: str | None
    parent_observed: bool
    parent: NtfsResourceRecord | None
    """The parent row this verdict was reached against.

    Carried out rather than looked up again by the caller. The verification has to read the
    parent to project from it, and a caller that also wants to show the parent — which the
    detail endpoint does — would otherwise fetch the same row a second time in the same
    request. Measured: it was one of two duplicated reads that made ``GET /resources/{path}``
    the most expensive read in the API.
    """

    reported: bool
    reported_reason: AclBoundaryReason | None
    reported_parent_acl_hash: str | None
    resource_acl_hash: str
    """The digest the server derives from this resource's stored ACEs — not the reported one."""

    parent_acl_hash: str | None
    """The same, for the parent. ``None`` when no run has read the parent."""

    projected_child_acl_hash: str | None
    """What the parent hands down to a child of this kind. ``None`` when the parent was not
    read, or has a NULL DACL, which projects nothing at all."""

    computed_reason: AclBoundaryReason | None

    @property
    def projection_available(self) -> bool:
        """Whether the parent's entries were in reach to project and compare."""
        return self.projected_child_acl_hash is not None

    @property
    def settled_without_the_parent(self) -> bool:
        """Whether the verdict needs no projection at all.

        A protected DACL refuses inheritance and a NULL DACL cannot have been inherited;
        a share root's parent is outside the share, which the path alone establishes.
        """
        return self.computed_reason in _SETTLED_WITHOUT_A_PARENT

    @property
    def computed(self) -> bool | None:
        """The server's own verdict, or ``None`` when it could not reach one."""
        if self.settled_without_the_parent:
            return True
        return (self.computed_reason is not None) if self.projection_available else None

    @property
    def agrees(self) -> bool | None:
        """``None`` when either side did not reach a comparable verdict."""
        if self.computed is None:
            return None
        if self.reported_reason in UNCOMPARED_BOUNDARY_REASONS:
            return None
        return self.reported == self.computed

    @property
    def parent_acl_hash_agrees(self) -> bool | None:
        """Whether the parent ADG holds is the reading the collector judged against.

        ``False`` does not mean the verdict is wrong — the parent may simply have been
        re-read since — but it does mean the verdict was made against a descriptor that is
        no longer the stored one, which is exactly the case where a stale boundary hides a
        change. ``None`` when either side is missing.
        """
        if self.reported_parent_acl_hash is None or self.parent_acl_hash is None:
            return None
        return self.reported_parent_acl_hash == self.parent_acl_hash


class ResourceRepository:
    """Server, share, and share-ACL queries against one session."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    @property
    def session(self) -> AsyncSession:
        """The session every read runs against.

        Exposed for the same reason as :attr:`app.repositories.MembershipRepository.session`:
        the repositories that wrap this one build themselves over the same connection.
        """
        return self._session

    # ---------------------------------------------------------------- servers

    async def list_servers(
        self,
        *,
        limit: int = DEFAULT_PAGE_SIZE,
        request: ListRequest | None = None,
        search: str | None = None,
    ) -> Page[ServerRecord]:
        """Every known server, in the request's order (default: by key)."""
        page_size = _page_size(limit)
        fetched = await fetch_page(
            self._session,
            request or ListRequest.first_page(SERVERS),
            select(current_servers, _share_count_column()),
            filters=_server_search(search),
            limit=page_size,
        )
        return _fetched_page(fetched, server_record)

    async def get_server(self, server_key: str) -> ServerRecord | None:
        row = (
            (
                await self._session.execute(
                    select(current_servers, _share_count_column()).where(
                        current_servers.c.server_key == server_key.casefold()
                    )
                )
            )
            .mappings()
            .one_or_none()
        )
        return None if row is None else server_record(row)

    async def count_servers(self, search: str | None = None) -> int:
        return int(
            (
                await self._session.execute(
                    select(func.count()).select_from(current_servers).where(*_server_search(search))
                )
            ).scalar_one()
        )

    async def servers_by_keys(self, keys: Sequence[str]) -> dict[str, ServerRecord]:
        if not keys:
            return {}
        rows = (
            (
                await self._session.execute(
                    select(current_servers, _share_count_column()).where(
                        current_servers.c.server_key.in_(sorted(set(keys)))
                    )
                )
            )
            .mappings()
            .all()
        )
        return {row["server_key"]: server_record(row) for row in rows}

    # ----------------------------------------------------------------- shares

    async def list_shares(
        self,
        server_key: str,
        *,
        limit: int = DEFAULT_PAGE_SIZE,
        request: ListRequest | None = None,
        search: str | None = None,
    ) -> Page[ShareRecord]:
        """Shares published by one server, in the request's order (default: by key)."""
        page_size = _page_size(limit)
        fetched = await fetch_page(
            self._session,
            request or ListRequest.first_page(SERVER_SHARES),
            select(current_smb_shares).where(
                current_smb_shares.c.server_key == server_key.casefold()
            ),
            filters=_share_search(search),
            limit=page_size,
        )
        return _fetched_page(fetched, share_record)

    async def count_shares(self, server_key: str, search: str | None = None) -> int:
        statement = (
            select(func.count())
            .select_from(current_smb_shares)
            .where(current_smb_shares.c.server_key == server_key.casefold(), *_share_search(search))
        )
        return int((await self._session.execute(statement)).scalar_one())

    async def list_all_shares(
        self,
        *,
        limit: int = DEFAULT_PAGE_SIZE,
        request: ListRequest | None = None,
        match: tuple[str | None, str | None, bool] | None = None,
        searched: bool = False,
        server_key: str | None = None,
    ) -> Page[ShareRecord]:
        """The current shares of every server, in the request's order (default: by key)."""
        fetched = await fetch_page(
            self._session,
            request or ListRequest.first_page(SHARES),
            select(current_smb_shares),
            filters=_all_share_filters(match, searched, server_key),
            limit=_page_size(limit),
        )
        return _fetched_page(fetched, share_record)

    async def count_all_shares(
        self,
        *,
        match: tuple[str | None, str | None, bool] | None = None,
        searched: bool = False,
        server_key: str | None = None,
    ) -> int:
        return await count_rows(
            self._session,
            select(current_smb_shares.c.share_key),
            _all_share_filters(match, searched, server_key),
        )

    async def get_share(self, share_key: str) -> ShareRecord | None:
        row = (
            (
                await self._session.execute(
                    select(current_smb_shares).where(
                        current_smb_shares.c.share_key == share_key.casefold()
                    )
                )
            )
            .mappings()
            .one_or_none()
        )
        return None if row is None else share_record(row)

    async def shares_by_keys(self, keys: Sequence[str]) -> dict[str, ShareRecord]:
        if not keys:
            return {}
        rows = (
            (
                await self._session.execute(
                    select(current_smb_shares).where(
                        current_smb_shares.c.share_key.in_(sorted(set(keys)))
                    )
                )
            )
            .mappings()
            .all()
        )
        return {row["share_key"]: share_record(row) for row in rows}

    async def has_aces(self, share_key: str) -> bool:
        """Whether any ACE names this share, even if the share itself was never described."""
        statement = select(
            select(current_smb_share_aces.c.ace_key)
            .where(current_smb_share_aces.c.share_key == share_key.casefold())
            .exists()
        )
        return bool((await self._session.execute(statement)).scalar_one())

    # -------------------------------------------------------------- share ACL

    async def share_acl(
        self,
        share_key: str,
        *,
        limit: int = DEFAULT_PAGE_SIZE,
        request: ListRequest | None = None,
    ) -> tuple[tuple[ShareAceRecord, ...], bool]:
        """One share's ACL in the request's order, plus whether more entries follow.

        The default is DACL order: ``order_index`` with nulls last, so a source that did not
        report a position gets no invented one, and ``ace_key`` keeps ties deterministic.
        """
        fetched = await fetch_page(
            self._session,
            request or ListRequest.first_page(SHARE_ACL),
            _ace_base(
                current_smb_share_aces,
                current_smb_share_aces.c.share_key == share_key.casefold(),
            ),
            limit=_page_size(limit),
        )
        return tuple(share_ace_record(row) for row in fetched.rows), fetched.has_more

    async def count_acl(self, share_key: str) -> int:
        statement = (
            select(func.count())
            .select_from(current_smb_share_aces)
            .where(current_smb_share_aces.c.share_key == share_key.casefold())
        )
        return int((await self._session.execute(statement)).scalar_one())

    # --------------------------------------------------------- NTFS resources

    # ------------------------------------------------------------ directories

    @staticmethod
    def _directory_filters(
        *,
        prefix: str | None,
        contains: str | None,
        server_key: str | None,
        share_key: str | None,
        acl_boundary: bool | None,
        resource_kind: str | None,
    ) -> list[Any]:
        """``q`` (a UNC path or server: the shared search prefix predicate; any other term, A-R5:
        a case-insensitive substring of the path) and the exact-match filters."""
        clauses: list[Any] = []
        if prefix is not None:
            clauses.append(resource_path_predicate(prefix))
        if contains is not None:
            clauses.append(substring(contains, _R.path))
        if server_key is not None:
            clauses.append(_R.server_key == server_key)
        if share_key is not None:
            clauses.append(_R.share_key == share_key)
        if acl_boundary is not None:
            clauses.append(_R.is_acl_boundary == acl_boundary)
        if resource_kind is not None:
            clauses.append(_R.resource_kind == resource_kind)
        return clauses

    async def list_directories(
        self,
        *,
        limit: int = DEFAULT_PAGE_SIZE,
        request: ListRequest | None = None,
        prefix: str | None = None,
        contains: str | None = None,
        server_key: str | None = None,
        share_key: str | None = None,
        acl_boundary: bool | None = None,
        resource_kind: str | None = None,
    ) -> Page[NtfsResourceRecord]:
        """The current directory rows, in the request's order (default: by path)."""
        fetched = await fetch_page(
            self._session,
            request or ListRequest.first_page(DIRECTORIES),
            select(current_ntfs_resources),
            filters=self._directory_filters(
                prefix=prefix,
                contains=contains,
                server_key=server_key,
                share_key=share_key,
                acl_boundary=acl_boundary,
                resource_kind=resource_kind,
            ),
            limit=_page_size(limit),
        )
        return _fetched_page(fetched, ntfs_resource_record)

    async def count_directories(
        self,
        *,
        prefix: str | None = None,
        contains: str | None = None,
        server_key: str | None = None,
        share_key: str | None = None,
        acl_boundary: bool | None = None,
        resource_kind: str | None = None,
    ) -> int:
        return await count_rows(
            self._session,
            select(current_ntfs_resources.c.resource_key),
            self._directory_filters(
                prefix=prefix,
                contains=contains,
                server_key=server_key,
                share_key=share_key,
                acl_boundary=acl_boundary,
                resource_kind=resource_kind,
            ),
        )

    async def get_ntfs_resource(self, resource_key: str) -> NtfsResourceRecord | None:
        """One directory, or ``None`` when no run has read its descriptor."""
        row = (
            (
                await self._session.execute(
                    select(current_ntfs_resources).where(
                        current_ntfs_resources.c.resource_key == resource_key.casefold()
                    )
                )
            )
            .mappings()
            .one_or_none()
        )
        return None if row is None else ntfs_resource_record(row)

    async def get_share_root_resource(self, share_key: str) -> NtfsResourceRecord | None:
        r"""The NTFS root of one share: the directory at ``\\server\share`` itself.

        The root's key is a function of the share's, so this is a primary-key lookup rather
        than a scan of the share's directories — and it cannot return a child by accident,
        which a "first resource under this share" query could.
        """
        return await self.get_ntfs_resource(_share_root_key(share_key))

    async def ntfs_resources_by_keys(self, keys: Sequence[str]) -> dict[str, NtfsResourceRecord]:
        if not keys:
            return {}
        rows = (
            (
                await self._session.execute(
                    select(current_ntfs_resources).where(
                        current_ntfs_resources.c.resource_key.in_(
                            sorted({key.casefold() for key in keys})
                        )
                    )
                )
            )
            .mappings()
            .all()
        )
        return {row["resource_key"]: ntfs_resource_record(row) for row in rows}

    async def has_ntfs_aces(self, resource_key: str) -> bool:
        """Whether any ACE names this path, even if the directory itself was never read."""
        statement = select(
            select(current_ntfs_aces.c.ace_key)
            .where(current_ntfs_aces.c.resource_key == resource_key.casefold())
            .exists()
        )
        return bool((await self._session.execute(statement)).scalar_one())

    # --------------------------------------------------------------- NTFS ACL

    async def ntfs_acl(
        self,
        resource_key: str,
        *,
        limit: int = DEFAULT_PAGE_SIZE,
        request: ListRequest | None = None,
    ) -> tuple[tuple[NtfsAceRecord, ...], bool]:
        """One directory's DACL in the request's order, plus whether more entries follow.

        The default is evaluation order, for the same reason as a share ACL: ``order_index``
        first with nulls last. A Deny ahead of an Allow and the same Deny behind it are
        different ACLs, so the position a collector reported is preserved, not re-derived.
        """
        fetched = await fetch_page(
            self._session,
            request or ListRequest.first_page(RESOURCE_ACL),
            _ace_base(
                current_ntfs_aces, current_ntfs_aces.c.resource_key == resource_key.casefold()
            ),
            limit=_page_size(limit),
        )
        return tuple(ntfs_ace_record(row) for row in fetched.rows), fetched.has_more

    async def count_ntfs_acl(self, resource_key: str) -> int:
        statement = (
            select(func.count())
            .select_from(current_ntfs_aces)
            .where(current_ntfs_aces.c.resource_key == resource_key.casefold())
        )
        return int((await self._session.execute(statement)).scalar_one())

    async def recompute_acl_hash(self, resource: NtfsResourceRecord) -> NtfsAclRecomputation:
        """Hash the ACEs this database holds for a path, for comparison with the reported one.

        Deliberately unpaged: the digest is over the whole DACL, and hashing a page of it
        would produce a number that looks like an answer and is not one. A DACL is tens of
        entries, so reading them all costs one indexed scan.

        **Entries can still disagree about position, and that is not an error here.** An
        ACE's identity excludes ``order_index`` — deliberately, so that reordering a DACL
        does not look like every entry being deleted and recreated. A reconciliation now
        takes the superseded entry out of current state, which removes the commonest way two
        rows came to claim position 0; what it cannot remove is a collision between entries
        that are *both* current, because nothing about the stored data forbids one. When it
        happens the normalizer rightly refuses to hash: the document would depend on which
        row came back first. The answer is to fall back to the *unordered* form, which the
        normal form exists to express. It says plainly that the server cannot establish
        evaluation order from what it holds, it can never collide with an ordered digest,
        and ``ordered: false`` reports it on the wire — all of which beats failing the
        request, which would take a directory's whole ACL off the air over one position.
        """
        rows = (
            (
                await self._session.execute(
                    select(current_ntfs_aces)
                    .where(current_ntfs_aces.c.resource_key == resource.resource_key)
                    .order_by(
                        current_ntfs_aces.c.order_index.nulls_last(), current_ntfs_aces.c.ace_key
                    )
                )
            )
            .mappings()
            .all()
        )
        entries = [ntfs_ace_record(row).acl_facts for row in rows]
        # A NULL DACL carries no entries by definition. Current entries can nonetheless
        # survive a run that found the descriptor replaced -- the NTFS scope may not have
        # been reconciled since -- so they are excluded from the document rather than allowed
        # to contradict it, and stored_ace_count still reports every current row, so
        # ace_count_agrees exposes the split.
        hashed = [] if not resource.dacl_present else entries
        try:
            normalized = normalize_acl(
                dacl_present=resource.dacl_present,
                dacl_protected=resource.dacl_protected,
                aces=hashed,
            )
        except DomainValidationError:
            normalized = normalize_acl(
                dacl_present=resource.dacl_present,
                dacl_protected=resource.dacl_protected,
                aces=[replace(entry, order_index=None) for entry in hashed],
            )
        return NtfsAclRecomputation(
            reported=resource.acl_hash,
            normalized=normalized,
            stored_ace_count=len(entries),
            declared_ace_count=resource.ace_count,
            hashed_entries=tuple(hashed),
        )

    async def verify_boundary(self, resource: NtfsResourceRecord) -> NtfsBoundaryVerification:
        """Redo the boundary judgement from the parent this database actually holds.

        Two indexed reads: this resource's ACEs and its parent's. The projection itself is
        pure (:func:`app.domain.projected_child_acl`), so the whole verdict is reproducible
        from the two ACL responses a client can fetch for itself.

        The parent is found by path, not by a stored link — see
        :attr:`NtfsResourceRecord.parent_key`. A parent no run has read gives
        ``projected_child_acl_hash=None``, which reads as *unknown*, never as *unchanged*.
        """
        own = await self.recompute_acl_hash(resource)

        parent_key = resource.parent_key
        parent = None if parent_key is None else await self.get_ntfs_resource(parent_key)

        projection: str | None = None
        parent_digest: str | None = None
        if parent is not None:
            parent_acl = await self.recompute_acl_hash(parent)
            parent_digest = parent_acl.computed
            projection = inherited_child_acl_hash(
                dacl_present=parent.dacl_present,
                aces=parent_acl.hashed_entries,
                for_container=resource.is_container,
            )

        computed_reason = boundary_reason_for(
            is_share_root=resource.is_share_root,
            # The server cannot know where a walk began; that is a fact about the run, not
            # about the estate. It judges on what it holds, and `agrees` withholds a verdict
            # whenever the collector's own reason says it never compared either.
            is_scan_root=False,
            dacl_present=resource.dacl_present,
            dacl_protected=resource.dacl_protected,
            acl_hash=own.computed,
            parent_dacl_present=None if parent is None else parent.dacl_present,
            parent_projection=projection,
        )

        return NtfsBoundaryVerification(
            resource_key=resource.resource_key,
            parent_key=parent_key,
            parent_observed=parent is not None,
            parent=parent,
            reported=resource.is_acl_boundary,
            reported_reason=resource.boundary_reason,
            reported_parent_acl_hash=resource.parent_acl_hash,
            resource_acl_hash=own.computed,
            parent_acl_hash=parent_digest,
            projected_child_acl_hash=projection,
            computed_reason=computed_reason,
        )

    # ------------------------------------------------------------- references

    async def shares_referencing(
        self,
        *,
        trustee_key: str | None = None,
        trustee_sid: Sid | None = None,
        limit: int = DEFAULT_PAGE_SIZE,
        request: ListRequest | None = None,
        ace_request: ListRequest | None = None,
    ) -> Page[ShareReferenceRecord]:
        """Shares whose ACL names a trustee, with the entries that name it.

        Pass ``trustee_key`` for one specific principal — including one server's BUILTIN
        group — or ``trustee_sid`` to ask about a SID wherever it appears. The second form
        is the right answer for a BUILTIN SID: "which shares grant S-1-5-32-544" is a
        question about every server that has one, and answering with a 409 would refuse a
        question that has a single correct answer.

        ``ace_request`` orders the entries inside each share by any column of the share ACL
        list (default: the ACL's own evaluation order).
        """
        page_size = _page_size(limit)
        predicate = _trustee_predicate(trustee_key, trustee_sid)

        fetched = await fetch_page(
            self._session,
            request or ListRequest.first_page(TRUSTEE_SHARES),
            select(_ACL_SHARES.c.share_key).select_from(
                _ACL_SHARES.outerjoin(
                    current_smb_shares, current_smb_shares.c.share_key == _ACL_SHARES.c.share_key
                )
            ),
            filters=[
                sa.exists().where(
                    current_smb_share_aces.c.share_key == _ACL_SHARES.c.share_key, predicate
                )
            ],
            limit=page_size,
        )
        has_more = fetched.has_more
        visible = [row["share_key"] for row in fetched.rows]
        if not visible:
            return Page(items=(), has_more=False, next_key=None)

        ace_rows = (
            (
                await self._session.execute(
                    _ace_base(
                        current_smb_share_aces,
                        sa.and_(current_smb_share_aces.c.share_key.in_(visible), predicate),
                    ).order_by(
                        current_smb_share_aces.c.share_key,
                        *order_by(ace_request or ListRequest.first_page(SHARE_ACL)),
                    )
                )
            )
            .mappings()
            .all()
        )
        grouped: dict[str, list[ShareAceRecord]] = {key: [] for key in visible}
        for row in ace_rows:
            grouped[row["share_key"]].append(share_ace_record(row))

        shares = await self.shares_by_keys(visible)
        items = tuple(
            ShareReferenceRecord(share_key=key, share=shares.get(key), aces=tuple(grouped[key]))
            for key in visible
        )
        return Page(items=items, has_more=has_more, next_key=fetched.next_key)

    async def count_shares_referencing(
        self, *, trustee_key: str | None = None, trustee_sid: Sid | None = None
    ) -> int:
        statement = (
            select(func.count(func.distinct(current_smb_share_aces.c.share_key)))
            .select_from(current_smb_share_aces)
            .where(_trustee_predicate(trustee_key, trustee_sid))
        )
        return int((await self._session.execute(statement)).scalar_one())

    async def reference_keys_for(self, principal_key: str) -> tuple[str, ...]:
        """Every resource key that names this principal, from the reference index."""
        rows = (
            await self._session.execute(
                select(principal_references.c.reference_key)
                .where(
                    principal_references.c.principal_key == principal_key,
                    principal_references.c.reference_kind == ReferenceKind.SMB_ACE.value,
                )
                .order_by(principal_references.c.reference_key)
            )
        ).all()
        return tuple(row[0] for row in rows)

    # ------------------------------------------------- whole ACLs, for evaluation

    async def full_ntfs_acl(
        self, resource_key: str, *, limit: int = MAX_ACL_FETCH
    ) -> tuple[NtfsAceRecord, ...]:
        """Every stored entry for one path, in evaluation order.

        Unpaged on purpose, and for the same reason :meth:`recompute_acl_hash` is: an
        access check is over a whole DACL. Evaluating a page of one would compute a Deny
        that the next page cancels, or grant through an Allow the previous page had already
        denied — a number that looks like an answer and is not one.

        ``limit`` is a ceiling, not a page size: one row beyond it is fetched deliberately
        so that a caller can tell "this is the whole ACL" from "this is as much of it as
        the ceiling allows", and report the difference rather than evaluating over a
        silently shortened DACL.
        """
        statement = (
            select(current_ntfs_aces)
            .where(current_ntfs_aces.c.resource_key == resource_key.casefold())
            .order_by(current_ntfs_aces.c.order_index.nulls_last(), current_ntfs_aces.c.ace_key)
            .limit(max(1, limit) + 1)
        )
        rows = (await self._session.execute(statement)).mappings().all()
        return tuple(ntfs_ace_record(row) for row in rows)

    async def full_share_acl(
        self, share_key: str, *, limit: int = MAX_ACL_FETCH
    ) -> tuple[ShareAceRecord, ...]:
        """Every stored entry for one share's ACL, in evaluation order."""
        statement = (
            select(current_smb_share_aces)
            .where(current_smb_share_aces.c.share_key == share_key.casefold())
            .order_by(
                current_smb_share_aces.c.order_index.nulls_last(), current_smb_share_aces.c.ace_key
            )
            .limit(max(1, limit) + 1)
        )
        rows = (await self._session.execute(statement)).mappings().all()
        return tuple(share_ace_record(row) for row in rows)

    async def ntfs_acls_for(
        self, keys: Sequence[str], *, limit: int = MAX_ACL_FETCH
    ) -> dict[str, tuple[NtfsAceRecord, ...]]:
        """Whole DACLs for several paths in one query, keyed by path.

        One statement for a page of resources rather than one per resource: the endpoint
        that lists what a principal can reach evaluates a page at a time, and a
        per-resource read would make its query count grow with the page size — the shape of
        every N+1 this project has already measured out of the other endpoints.

        A key with no entries is absent from the result rather than mapped to an empty
        tuple, because the two mean different things — no ACL was stored, versus an ACL with
        no entries — and only the caller holding the resource row can tell which.
        """
        folded = sorted({key.casefold() for key in keys})
        if not folded:
            return {}
        statement = (
            select(current_ntfs_aces)
            .where(current_ntfs_aces.c.resource_key.in_(folded))
            .order_by(
                current_ntfs_aces.c.resource_key,
                current_ntfs_aces.c.order_index.nulls_last(),
                current_ntfs_aces.c.ace_key,
            )
        )
        rows = (await self._session.execute(statement)).mappings().all()
        return _group_by_key(rows, "resource_key", ntfs_ace_record, limit)

    async def share_acls_for(
        self, keys: Sequence[str], *, limit: int = MAX_ACL_FETCH
    ) -> dict[str, tuple[ShareAceRecord, ...]]:
        """Whole share ACLs for several shares in one query, keyed by share."""
        folded = sorted({key.casefold() for key in keys})
        if not folded:
            return {}
        statement = (
            select(current_smb_share_aces)
            .where(current_smb_share_aces.c.share_key.in_(folded))
            .order_by(
                current_smb_share_aces.c.share_key,
                current_smb_share_aces.c.order_index.nulls_last(),
                current_smb_share_aces.c.ace_key,
            )
        )
        rows = (await self._session.execute(statement)).mappings().all()
        return _group_by_key(rows, "share_key", share_ace_record, limit)

    # --------------------------------------------- candidates for one principal

    async def resources_named_by(
        self,
        principal_keys: Sequence[str],
        *,
        limit: int = DEFAULT_PAGE_SIZE,
        after: str | None = None,
        scope: CandidateScope | None = None,
    ) -> Page[str]:
        """Paths whose evaluation could possibly involve one of these principals.

        The bounded candidate set behind "what can this principal reach": the trustees of
        an access token, resolved through the reference index, rather than every directory
        in the estate evaluated against every principal in the domain.

        **A union, not just the index.** A path with a NULL DACL grants everyone full
        access and names nobody, so it appears in no reference row — and an answer that
        silently omitted exactly the paths open to the world would invert the finding this
        tool exists to produce. It is a second indexed read
        (``ix_ntfs_resources_null_dacl``), unioned into the same keyset page.

        **The reference index is not itself current state.** It is append-only -- a row
        records that an ACL once named a principal -- and a directory whose entries a
        reconciled scan proved gone would otherwise keep offering itself as a candidate
        forever, to be listed with a verdict of no access on a path that may not even
        exist. So each reference is confirmed against the entry it stands for
        (:func:`_still_named`), which settles both cases at once: closing a resource closes
        its entries too, so a removed directory names nobody either.
        """
        page_size = _page_size(limit)
        if not principal_keys:
            return Page(items=(), has_more=False, next_key=None)

        return await self._candidate_page(_resource_source(principal_keys, scope), page_size, after)

    async def shares_named_by(
        self,
        principal_keys: Sequence[str],
        *,
        limit: int = DEFAULT_PAGE_SIZE,
        after: str | None = None,
        scope: CandidateScope | None = None,
    ) -> Page[str]:
        """Shares whose ACL names one of these principals.

        No union here, and the asymmetry with :meth:`resources_named_by` is deliberate: a
        share with no stored ACL is *unknown*, not unrestricted. Listing it as a candidate
        on that basis would assert that an unread ACL grants something.
        """
        page_size = _page_size(limit)
        if not principal_keys:
            return Page(items=(), has_more=False, next_key=None)

        return await self._candidate_page(_share_source(principal_keys, scope), page_size, after)

    async def named_by_page(
        self,
        principal_keys: Sequence[str],
        *,
        shares: bool,
        request: ListRequest,
        limit: int,
        scope: CandidateScope | None = None,
    ) -> tuple[Page[str], int]:
        """One page of the same candidates, ordered by a name key, and the candidate count.

        SQL keyset like every other list: no evaluation happens before the order is known, so
        this order has no cap. The count is of candidates, which is not a count of grants.
        """
        if not principal_keys:
            return Page(items=(), has_more=False, next_key=None), 0
        combined = (_share_source if shares else _resource_source)(principal_keys, scope).subquery()
        base = select(combined.c.candidate_key).select_from(
            combined.outerjoin(
                current_smb_shares, current_smb_shares.c.share_key == combined.c.candidate_key
            )
            if shares
            else combined
        )
        fetched = await fetch_page(
            self._session, request, base, filters=[], limit=_page_size(limit)
        )
        total = await count_rows(self._session, base, [])
        return (
            Page(
                items=tuple(row["candidate_key"] for row in fetched.rows),
                has_more=fetched.has_more,
                next_key=fetched.next_key,
            ),
            total,
        )

    async def count_named_by(
        self,
        principal_keys: Sequence[str],
        *,
        shares: bool,
        scope: CandidateScope | None = None,
    ) -> int:
        """How many candidates there are, for an evaluate-all cap decided before reading any."""
        if not principal_keys:
            return 0
        source = (_share_source if shares else _resource_source)(principal_keys, scope).subquery()
        return int(
            (await self._session.execute(select(sa.func.count()).select_from(source))).scalar_one()
        )

    async def _candidate_page(
        self, source: Select[Any] | CompoundSelect[Any], page_size: int, after: str | None
    ) -> Page[str]:
        """One keyset page of candidate keys out of a (possibly unioned) indexed source."""
        combined = source.subquery()
        statement = (
            select(combined.c.candidate_key).order_by(combined.c.candidate_key).limit(page_size + 1)
        )
        if after is not None:
            statement = statement.where(combined.c.candidate_key > after)
        keys = [row[0] for row in (await self._session.execute(statement)).all()]
        has_more = len(keys) > page_size
        visible = tuple(keys[:page_size])
        return Page(
            items=visible,
            has_more=has_more,
            next_key=visible[-1] if has_more and visible else None,
        )


def _group_by_key(
    rows: Sequence[RowMapping],
    column: str,
    build: Callable[[RowMapping], ItemT],
    limit: int,
) -> dict[str, tuple[ItemT, ...]]:
    """Fold ordered rows into per-key tuples, keeping one row past the ceiling.

    The extra row is what lets the caller report truncation rather than evaluating a DACL
    it does not know is incomplete.
    """
    grouped: dict[str, list[ItemT]] = {}
    for row in rows:
        bucket = grouped.setdefault(row[column], [])
        if len(bucket) <= limit:
            bucket.append(build(row))
    return {key: tuple(value) for key, value in grouped.items()}


def _share_root_key(share_key: str) -> str:
    r"""``fs01|finance`` to the resource key of ``\\FS01\Finance``.

    The share key already carries the two path components, so the root's identity is a
    function of it. Building the path here rather than storing a second pointer keeps the
    link between a share and its NTFS root derivable from either side.
    """
    server, separator, name = share_key.partition("|")
    if not separator or not server or not name:
        raise ValueError(
            f"{share_key!r} is not a share key. Expected 'server|share', which is what "
            "SmbShare.identity_key produces."
        )
    return UncPath(server=server, share=name).comparison_key


def _still_named(aces: Any, container_column: str) -> Any:
    """Whether a reference row still corresponds to an entry that is currently present.

    ``principal_references`` is an index over what has ever been observed and is never
    pruned, so it answers "could this principal be involved here" out of history. Confirming
    each row against the current ACL keeps the candidate set from outliving the entries that
    justified it, and costs one probe of ``ix_ntfs_aces_trustee`` / ``ix_smb_share_aces_
    trustee`` -- ``(trustee_key, container)``, which is exactly the pair being matched.
    """
    return (
        select(aces.c.ace_key)
        .where(
            aces.c[container_column] == principal_references.c.reference_key,
            aces.c.trustee_key == principal_references.c.principal_key,
        )
        .exists()
    )


@dataclass(frozen=True, slots=True)
class CandidateScope:
    r"""Narrowing of the candidate set, applied in the candidate SQL (before counting/evaluating).

    Both fields are already normalised by the caller (case-folded, validated). For directories
    ``prefix`` is the comparison key of a directory: it selects that directory and everything
    beneath it. For shares it is the start of the share name. ``server`` is a case-folded server
    name. A key is matched with ``starts_with`` and an equality, never ``LIKE``: the backslash of
    a UNC path is ``LIKE``'s escape character and ``_`` is one of its wildcards.
    """

    server: str | None = None
    prefix: str | None = None


def _resource_scope(column: Any, scope: CandidateScope | None) -> list[Any]:
    """Predicates on a directory key (``\\\\server\\share\\...``, case-folded)."""
    if scope is None:
        return []
    clauses: list[Any] = []
    if scope.server is not None:
        clauses.append(func.starts_with(column, f"\\\\{scope.server}\\"))
    if scope.prefix is not None:
        clauses.append(
            sa.or_(column == scope.prefix, func.starts_with(column, f"{scope.prefix}\\"))
        )
    return clauses


def _share_scope(column: Any, scope: CandidateScope | None) -> list[Any]:
    """Predicates on a share key (``server|name``, case-folded)."""
    if scope is None:
        return []
    clauses: list[Any] = []
    if scope.server is not None:
        clauses.append(func.starts_with(column, f"{scope.server}|"))
    if scope.prefix is not None:
        clauses.append(func.starts_with(func.split_part(column, "|", 2), scope.prefix))
    return clauses


def _resource_source(
    principal_keys: Sequence[str], scope: CandidateScope | None = None
) -> CompoundSelect[Any]:
    """Directory candidates: the paths whose ACL names one of the keys, plus every NULL DACL."""
    named = select(principal_references.c.reference_key.label("candidate_key")).where(
        principal_references.c.principal_key.in_(sorted(set(principal_keys))),
        principal_references.c.reference_kind == ReferenceKind.NTFS_ACE.value,
        _still_named(current_ntfs_aces, "resource_key"),
        *_resource_scope(principal_references.c.reference_key, scope),
    )
    unrestricted = select(current_ntfs_resources.c.resource_key.label("candidate_key")).where(
        ~current_ntfs_resources.c.dacl_present,
        *_resource_scope(current_ntfs_resources.c.resource_key, scope),
    )
    return named.union(unrestricted)


def _share_source(
    principal_keys: Sequence[str], scope: CandidateScope | None = None
) -> Select[Any]:
    """Share candidates: the shares whose ACL names one of the keys, each share once.

    ``DISTINCT``: a reference row exists per (trustee, share), so a principal whose token holds
    two groups named on one share would otherwise get that share as two candidates (a repeated
    row, and a ``total`` that counts candidates). The directory source needs none: it is a
    ``UNION``.
    """
    return (
        select(principal_references.c.reference_key.label("candidate_key"))
        .where(
            principal_references.c.principal_key.in_(sorted(set(principal_keys))),
            principal_references.c.reference_kind == ReferenceKind.SMB_ACE.value,
            _still_named(current_smb_share_aces, "share_key"),
            *_share_scope(principal_references.c.reference_key, scope),
        )
        .distinct()
    )


def _trustee_predicate(trustee_key: str | None, trustee_sid: Sid | None) -> Any:
    if trustee_key is not None:
        return current_smb_share_aces.c.trustee_key == trustee_key
    if trustee_sid is not None:
        return current_smb_share_aces.c.trustee_sid == trustee_sid.value
    raise ValueError("A trustee query needs either trustee_key or trustee_sid.")


def _share_count_column() -> Any:
    """Shares per server, as a correlated count (see :data:`_SHARE_COUNT`).

    A scalar subquery rather than a join with ``GROUP BY``: the page is at most a few
    hundred servers and the count is an index-only scan on ``ix_smb_shares_server``, while
    the join would have to be an outer one to keep a server that publishes nothing.
    """
    return _SHARE_COUNT.label("share_count")


def _all_share_filters(
    match: tuple[str | None, str | None, bool] | None, searched: bool, server_key: str | None
) -> list[Any]:
    """``q`` (the shared /search predicate; nothing at all when the term names no share) and
    the exact ``server`` filter."""
    clauses: list[Any] = []
    if searched:
        if match is None:
            clauses.append(sa.false())
        else:
            term, server, anywhere = match
            clauses += share_match_predicates(term, server_key=server, anywhere=anywhere)
    if server_key is not None:
        clauses.append(current_smb_shares.c.server_key == server_key)
    return clauses


def _page_size(limit: int) -> int:
    return max(1, min(limit, MAX_PAGE_SIZE))


def _fetched_page(fetched: Any, build: Callable[[RowMapping], ItemT]) -> Page[ItemT]:
    return Page(
        items=tuple(build(row) for row in fetched.rows),
        has_more=fetched.has_more,
        next_key=fetched.next_key,
    )


#: The record constructors are public so that :mod:`app.history.repository` can rebuild
#: the same records from a version's stored state. One constructor per record, used by
#: both the current-state read and the point-in-time read, is what keeps a historical
#: answer from being a differently-shaped object than the live one it is compared with.
def server_record(row: RowLike) -> ServerRecord:
    return ServerRecord(
        server_key=row["server_key"],
        name=row["name"],
        dns_host_name=row["dns_host_name"],
        netbios_name=row["netbios_name"],
        computer_sid=row["computer_sid"],
        domain_sid=row["domain_sid"],
        is_domain_member=row["is_domain_member"],
        operating_system=row["operating_system"],
        source_key=row["source_key"],
        first_observed_at=row["first_observed_at"],
        first_observed_run_id=row["first_observed_run_id"],
        last_observed_at=row["last_observed_at"],
        last_observed_run_id=row["last_observed_run_id"],
        share_count=int(row["share_count"]) if "share_count" in row else 0,
    )


def share_record(row: RowLike) -> ShareRecord:
    return ShareRecord(
        share_key=row["share_key"],
        server_key=row["server_key"],
        name=row["name"],
        local_path=row["local_path"],
        share_type=ShareType(row["share_type"]),
        description=row["description"],
        concurrent_user_limit=row["concurrent_user_limit"],
        caching_mode=row["caching_mode"],
        is_special=row["is_special"],
        source_key=row["source_key"],
        first_observed_at=row["first_observed_at"],
        first_observed_run_id=row["first_observed_run_id"],
        last_observed_at=row["last_observed_at"],
        last_observed_run_id=row["last_observed_run_id"],
    )


def ntfs_resource_record(row: RowLike) -> NtfsResourceRecord:
    return NtfsResourceRecord(
        resource_key=row["resource_key"],
        path=row["path"],
        server_key=row["server_key"],
        share_key=row["share_key"],
        local_path=row["local_path"],
        owner_sid=row["owner_sid"],
        group_sid=row["group_sid"],
        dacl_present=bool(row["dacl_present"]),
        dacl_protected=bool(row["dacl_protected"]),
        inheritance_enabled=bool(row["inheritance_enabled"]),
        is_acl_boundary=bool(row["is_acl_boundary"]),
        ace_count=int(row["ace_count"]),
        depth_from_share_root=row["depth_from_share_root"],
        resource_kind=ResourceKind(row["resource_kind"]),
        boundary_reason=(
            None if row["boundary_reason"] is None else AclBoundaryReason(row["boundary_reason"])
        ),
        acl_hash=row["acl_hash"],
        parent_acl_hash=row["parent_acl_hash"],
        source_key=row["source_key"],
        first_observed_at=row["first_observed_at"],
        first_observed_run_id=row["first_observed_run_id"],
        last_observed_at=row["last_observed_at"],
        last_observed_run_id=row["last_observed_run_id"],
    )


def ntfs_ace_record(row: RowLike) -> NtfsAceRecord:
    return NtfsAceRecord(
        ace_key=row["ace_key"],
        resource_key=row["resource_key"],
        trustee_sid=row["trustee_sid"],
        trustee_key=row["trustee_key"],
        ace_type=AceType(row["ace_type"]),
        access_mask=int(row["access_mask"]),
        ace_flags=int(row["ace_flags"]),
        source=AceSource(row["source"]),
        inherited_from=row["inherited_from"],
        order_index=row["order_index"],
        source_key=row["source_key"],
        first_observed_at=row["first_observed_at"],
        first_observed_run_id=row["first_observed_run_id"],
        last_observed_at=row["last_observed_at"],
        last_observed_run_id=row["last_observed_run_id"],
    )


def share_ace_record(row: RowLike) -> ShareAceRecord:
    permission = row["permission"]
    return ShareAceRecord(
        ace_key=row["ace_key"],
        share_key=row["share_key"],
        trustee_sid=row["trustee_sid"],
        trustee_key=row["trustee_key"],
        ace_type=AceType(row["ace_type"]),
        access_mask=None if row["access_mask"] is None else int(row["access_mask"]),
        permission=None if permission is None else SharePermission(permission),
        right_token=row["right_token"],
        order_index=row["order_index"],
        source_key=row["source_key"],
        first_observed_at=row["first_observed_at"],
        first_observed_run_id=row["first_observed_run_id"],
        last_observed_at=row["last_observed_at"],
        last_observed_run_id=row["last_observed_run_id"],
    )
