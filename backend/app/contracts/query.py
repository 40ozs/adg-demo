"""C17 (ebm-contracts 1.1.0, B17): ``x-ebm-query`` on every collection and search operation.

The declaration is generated, never typed beside the route (contracts.md C17). Its names come
from the FastAPI dependant of the route that serves the operation, and its value kinds from
the parameter schemas FastAPI already publishes. The table below holds only what the parsers
cannot say: the paging style and ``total`` of each list, its fixed order, where the answer
states it is partial, and the parameters whose behaviour the schema does not show: closed sets
parsed by hand (each names the enum the parser checks against), selectors that answer 404, and
the one search parameter. :func:`declare` refuses a table entry that names a parameter the
route does not read, or a route that reads one the document does not publish.

The same pass writes what openapi-conventions §4 asks of every parameter (a description, with
generated text that states what an unknown or malformed value does) and of every response
(the shared ``X-Request-ID`` header, §10.9). Existing routes keep ignoring unknown parameter
names (C8 allows it; D-23) and now say so; the demo adapters refuse them.
"""

from __future__ import annotations

import enum
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any, Final, Literal

from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute, iter_route_contexts

from app.alerts import AlertStatus, AlertTrigger, WatchKind
from app.api.deps import PRINTABLE_IDENTIFIER, SESSION_PROVIDERS
from app.api.errors import MESSAGES, REQUEST_ID_PATTERN
from app.api.pagination import DEFAULT_LIMIT
from app.domain.search import MAX_SEARCH_TERM, MIN_SEARCH_TERM
from app.history.repository import MAX_TIMELINE_VERSIONS
from app.listing import CURSOR_BINDING, LISTINGS, SEARCH_MAX, SEARCH_MIN, Declared
from app.models.schema import RiskFindingStatus
from app.repositories.operations import MAX_ERROR_CODES
from app.repositories.resources import SHARE_ACL
from app.repositories.search import MAX_HITS_PER_CATEGORY
from app.risk_engine import Confidence, RuleId, Severity

__all__ = [
    "DIRECT_ENGINE",
    "PAGING",
    "QUERIES",
    "Query",
    "QueryTableError",
    "declare",
    "document_query_timeouts",
    "document_request_ids",
]

#: The paging parameters. Every other documented query parameter is named in the declaration.
PAGING: Final = frozenset({"limit", "cursor", "offset"})

Style = Literal["keyset", "offset", "bounded", "none"]
Total = Literal["exact_visible", "lower_bound", "absent"]
#: ``selector``: names the object the route answers about; declared ``values: pattern`` with no
#: ``no_match`` (an unknown one answers 404). C17 has no value for it yet: a candidate for its
#: next minor, recorded in docs/ebm/B17-api.md.
Kind = Literal["closed", "open", "pattern", "boolean", "range", "selector"]

COLLECTION_STATUS: Final = {"route": "/api/v1/collection/status"}
TRAVERSAL = (
    "Repeat a bounded traversal ceiling to change it; the answer's traversal block says when "
    "a ceiling cut the result short."
)


class QueryTableError(RuntimeError):
    """The table and the routes disagree. Raised while the document is built."""


@dataclass(frozen=True)
class Query:
    """One collection or search operation's declaration inputs. See the module docstring."""

    style: Style
    total: Total
    order: str
    signals: tuple[Mapping[str, str], ...] = ()
    kinds: Mapping[str, Kind] = field(default_factory=dict)
    #: Hand-parsed closed sets: parameter -> the enum its parser accepts (anything else 422).
    closed: Mapping[str, type[enum.Enum] | tuple[str, ...]] = field(default_factory=dict)
    #: Extra generated text for a parameter, where its answer to an unknown value is special.
    notes: Mapping[str, str] = field(default_factory=dict)
    search: Mapping[str, Any] | None = None
    unknown_names: Literal["ignored", "refused"] = "ignored"
    #: The page size when ``limit`` is absent, where the schema does not publish it.
    limit_default: int = DEFAULT_LIMIT


def _substring(*fields: str) -> dict[str, Any]:
    """The per-list ``q`` of D-ADG-9: a case-insensitive substring of the listed fields."""
    return {
        "param": "q",
        "fields": list(fields),
        "match": "substring",
        "normalization": (
            "Case-insensitive; %, _ and \\ in the term match themselves; the term is trimmed."
        ),
        "min_length": SEARCH_MIN,
        "max_length": SEARCH_MAX,
        "visible_fields_only": True,
        "screening": None,
        "cap": None,
    }


_HOST: Final[Kind] = "selector"
_HOST_NOTE = "It qualifies the path's identifier; a pair that names no principal answers 404."
_FORMAT: Final[Kind] = "pattern"
_SID_NOTE = (
    "A SID, optionally prefixed with the host that scopes a BUILTIN SID (fs01|S-1-5-32-544)."
)
_SCOPE_NOTES: Final = {
    "share": "A share key, <server>|<share> (fs01|finance).",
    "directory": "A UNC path (\\\\fs01\\finance); the directory and everything beneath it.",
    "principal": _SID_NOTE,
    "group": _SID_NOTE,
}
_NARROWING_NOTES: Final = {
    "server": (
        "One file server, case-insensitive. Applied to the candidates before they are counted "
        "or evaluated, so it lowers the count the evaluate-all limit sees; part of the cursor."
    ),
}
_PATH_PREFIX_NOTE = (
    "A UNC path (at least \\\\server\\share): the directory and everything beneath it. "
    "Applied before counting and evaluating; part of the cursor."
)
_SHARE_PREFIX_NOTE = (
    "The start of a share name, case-insensitive. Applied before counting and evaluating; "
    "part of the cursor."
)
_ACCESS_SIGNALS = ({"pointer": "/complete"}, {"pointer": "/truncation"}, COLLECTION_STATUS)
#: B16 (design §9.1): each of these lists carries its own coverage marker.
_COLLECTED = ({"pointer": "/coverage"}, COLLECTION_STATUS)

#: Every collection and search operation ADG serves, by path (all GET).
QUERIES: Final[dict[str, Query]] = {
    "/api/v1/access/paths": Query(
        "offset",
        "lower_bound",
        "The engine's own enumeration order, which /explain shares.",
        _ACCESS_SIGNALS,
        # resource is format-checked (a UNC path, never a share key: _resource_key), so a
        # malformed one is refused; only a well-formed unknown directory is answered.
        kinds={"principal": "selector", "host": _HOST, "resource": "pattern"},
        notes={
            "host": _HOST_NOTE,
            "resource": (
                "A directory ADG holds nothing about is answered, with what is missing stated "
                "in the answer, not refused."
            ),
        },
    ),
    "/api/v1/access/principals/{identifier}/resources": Query(
        # a name key pages by keyset in SQL, an engine key (access, rights, layer, certainty)
        # by offset over a complete evaluation; the weaker guarantee is declared.
        "offset",
        "exact_visible",
        "By directory (its comparison key). The total counts candidates (names on an ACL, "
        "plus NULL DACLs), not grants.",
        _COLLECTED,
        kinds={"host": _HOST, "path_prefix": _FORMAT},
        notes={"host": _HOST_NOTE, **_NARROWING_NOTES, "path_prefix": _PATH_PREFIX_NOTE},
    ),
    "/api/v1/access/principals/{identifier}/shares": Query(
        "offset",
        "exact_visible",
        "By share (server, then name). The total counts candidates, not grants.",
        _COLLECTED,
        kinds={"host": _HOST},
        # The schema's enum offers local too, and the route refuses it: a share is remote.
        closed={"access_path": ("remote_smb",)},
        notes={
            "host": _HOST_NOTE,
            **_NARROWING_NOTES,
            "share": _SHARE_PREFIX_NOTE,
            "access_path": "Here 'local' is refused: a share is reached remotely.",
        },
    ),
    "/api/v1/access/resources/{resource}/principals": Query(
        "offset",
        "lower_bound",
        "By principal key. An engine key (access, rights, layer, certainty) is the unchanged "
        "engine run over every candidate, refused past a cap.",
        ({"pointer": "/enumeration"}, {"pointer": "/findings"}, COLLECTION_STATUS),
    ),
    "/api/v1/alerts": Query(
        "keyset",
        "exact_visible",
        "Most recently raised first, then by alert key (descending).",
        closed={"status": AlertStatus, "trigger": AlertTrigger},
        search=_substring(
            "summary", "watch_label", "trigger", "resource_key", "share_key", "principal_key"
        ),
    ),
    "/api/v1/alerts/{key}": Query(
        "keyset",
        "exact_visible",
        "The `events` list: newest occurrence first, then by event id (descending). "
        "`deliveries` is not paged.",
    ),
    "/api/v1/alerts/watches": Query(
        "none", "absent", "By watch kind, then by watch key.", closed={"kind": WatchKind}
    ),
    "/api/v1/changes": Query(
        # time pages by position in the stream; every other key by offset over the classified
        # window; the weaker guarantee is declared.
        "offset",
        "lower_bound",
        "Newest version first, then by version id (-at). Any other key orders the whole "
        "window, then the object key.",
        ({"pointer": "/scan_exhausted"}, COLLECTION_STATUS),
        # Format-checked by app.changes.scope before any read; server is only case-folded.
        kinds=dict.fromkeys(("share", "directory", "principal", "group"), _FORMAT),
        notes=_SCOPE_NOTES,
        search=_substring("key", "container_key", "related_key", "rule_ids", "reasons"),
    ),
    "/api/v1/changes/timeline": Query(
        "bounded",
        "absent",
        "Newest transition first.",
        ({"pointer": "/truncated"}, COLLECTION_STATUS),
        limit_default=MAX_TIMELINE_VERSIONS,
    ),
    "/api/v1/collection/operations": Query(
        "keyset",
        "exact_visible",
        "The `errors` list: the most-reported code first, then by code (descending). `scopes` "
        "and `counts` are not paged.",
        limit_default=MAX_ERROR_CODES,
    ),
    "/api/v1/directories": Query(
        "keyset",
        "exact_visible",
        "By path (case-insensitive), then by directory key.",
        _COLLECTED,
        kinds={"share": _FORMAT},
        closed={"resource_kind": ("directory", "file")},
        notes={
            "server": "A host name, case-insensitive; one with no directories gives an empty list.",
            "share": "A share key (fs01|finance) or a UNC path; part of the cursor.",
        },
        search={
            **_substring("path"),
            "normalization": (
                "A UNC path or a server (\\\\fs01) is read as /search reads it: a prefix of the "
                "case-folded canonical path, the same predicate as the directories category of "
                "/search. Any other term (a name or a SID) is a case-insensitive substring of the "
                "path, %, _ and \\ matching themselves, and is reported as interpreted_as name."
            ),
        },
    ),
    "/api/v1/governance/campaigns": Query(
        "keyset", "exact_visible", "Newest campaign first, then by campaign id (descending)."
    ),
    "/api/v1/governance/campaigns/{campaign_id}/assignments": Query(
        "none", "absent", "By reviewer, then by assignment id."
    ),
    "/api/v1/governance/campaigns/{campaign_id}/audit": Query(
        "offset", "exact_visible", "Chain order, oldest event first."
    ),
    "/api/v1/governance/campaigns/{campaign_id}/drift": Query(
        "offset",
        "exact_visible",
        # items_for_drift is list_items: the same order, so a page never repeats or skips.
        "By target key, then by item id.",
        ({"pointer": "/has_more"}, COLLECTION_STATUS),
    ),
    "/api/v1/governance/campaigns/{campaign_id}/items": Query(
        "keyset", "exact_visible", "By target key, then by item id."
    ),
    "/api/v1/governance/owners": Query(
        "offset", "absent", "By target key, then by ownership role."
    ),
    "/api/v1/governance/queue": Query(
        "none", "absent", "Campaigns with the most urgent deadline first."
    ),
    "/api/v1/groups/{identifier}/effective-members": Query(
        "offset",
        "lower_bound",
        "By hops from the group, then by principal key.",
        ({"pointer": "/traversal"}, COLLECTION_STATUS),
        kinds={"host": _HOST},
        notes={"host": _HOST_NOTE},
    ),
    "/api/v1/groups/{identifier}/members": Query(
        "keyset",
        "exact_visible",
        "By member key, then by edge key.",
        _COLLECTED,
        kinds={"host": _HOST},
        notes={"host": _HOST_NOTE},
    ),
    "/api/v1/groups/{identifier}/resource-impact": Query(
        "keyset",
        "absent",
        "By resource key.",
        ({"pointer": "/membership"}, COLLECTION_STATUS),
        kinds={"host": _HOST},
        notes={"host": _HOST_NOTE},
    ),
    "/api/v1/principals": Query(
        "keyset",
        "exact_visible",
        "By principal key.",
        _COLLECTED,
        search=_substring(
            "sid", "display_name", "sam_account_name", "user_principal_name", "last_known_name"
        ),
    ),
    "/api/v1/principals/{identifier}/groups": Query(
        # direct pages by key and effective by offset; the weaker guarantee is declared.
        "offset",
        "lower_bound",
        "direct: by group key, then by edge key. effective: by hops, then by principal key.",
        ({"pointer": "/traversal"}, COLLECTION_STATUS),
        kinds={"host": _HOST},
        closed={"scope": ("direct", "effective")},
        notes={"host": _HOST_NOTE},
    ),
    "/api/v1/principals/{trustee}/shares": Query(
        "keyset",
        "exact_visible",
        "By share (server, then name); the entries inside each share keep the ACL's own order "
        "unless ace_sort says otherwise.",
        _COLLECTED,
        # ace_sort orders the entries inside each share; it is not a filter, but ebm.query/1
        # has no other place for a second order, so it is declared as a closed value set.
        closed={"ace_sort": (*SHARE_ACL.sort_names, *(f"-{n}" for n in SHARE_ACL.sort_names))},
    ),
    "/api/v1/remediation": Query(
        "offset", "absent", "Most recently requested first, then by plan id."
    ),
    "/api/v1/remediation/candidates": Query(
        "offset", "absent", "Most recently decided first, then by decision id."
    ),
    "/api/v1/remediation/{plan_id}/audit": Query(
        # events_for_chain reads at most 1,000 and the route drops its has_more: no signal
        # to declare (finding in docs/ebm/B17-api.md).
        "bounded",
        "absent",
        "Chain order, oldest event first; at most the first 1,000 events.",
    ),
    "/api/v1/remediation/{plan_id}/exports": Query(
        "none", "absent", "Oldest export first, then by export id."
    ),
    "/api/v1/resources/{resource}/acl": Query(
        "keyset",
        "exact_visible",
        "ACL order (unordered entries last), then by entry key.",
        _COLLECTED,
    ),
    "/api/v1/risks/evaluations": Query("bounded", "absent", "Most recent evaluation first."),
    "/api/v1/risks/findings": Query(
        "keyset",
        "exact_visible",
        "Most severe first, then most confident, then first detected, then by finding key.",
        ({"pointer": "/coverage"}, COLLECTION_STATUS),
        closed={
            "status": RiskFindingStatus,
            "severity": Severity,
            "confidence": Confidence,
            "rule": RuleId,
        },
        search=_substring("rule title", "rule_id", "resource_key", "share_key", "principal_key"),
    ),
    "/api/v1/risks/rules": Query("none", "absent", "The rule catalogue's own order."),
    "/api/v1/scan-runs": Query(
        "keyset", "exact_visible", "Newest run first, then by run id (descending)."
    ),
    "/api/v1/search": Query(
        "bounded",
        "absent",
        "Each category sorted by the chosen key (default name), then cut to the cap; "
        "match_counts states each searched category's total.",
        ({"pointer": "/truncated"}, {"pointer": "/not_searched"}, COLLECTION_STATUS),
        search={
            "param": "q",
            "fields": [
                "sid",
                "display_name",
                "sam_account_name",
                "user_principal_name",
                "last_known_name",
                "server_key",
                "dns_host_name",
                "share_name",
                "path",
            ],
            "match": "substring",
            "normalization": (
                "Case-insensitive. The term is first read by shape (a SID, a UNC path, a "
                "server, or a name) and only the matching categories are searched; the "
                "answer's interpretation says which. A SID-shaped term is matched exactly "
                "against sid, not as part of one (use /api/v1/principals?q= for part of a SID); "
                "a name is matched as a substring; a UNC path is matched from its start, on "
                "the case-folded path."
            ),
            "min_length": MIN_SEARCH_TERM,
            "max_length": MAX_SEARCH_TERM,
            # last_known_name is matched and not shown in a hit.
            "visible_fields_only": False,
            "screening": None,
            "cap": {"per": "category", "limit": MAX_HITS_PER_CATEGORY, "signal": "/truncated"},
        },
    ),
    "/api/v1/servers": Query(
        "keyset",
        "exact_visible",
        "By server key.",
        _COLLECTED,
        search=_substring(
            "server_key", "name", "dns_host_name", "netbios_name", "operating_system"
        ),
    ),
    "/api/v1/servers/{server}/shares": Query(
        "keyset",
        "exact_visible",
        "By share key.",
        _COLLECTED,
        search=_substring("name", "unc_path", "description", "local_path"),
    ),
    "/api/v1/shares": Query(
        "keyset",
        "exact_visible",
        "By share key (server, then name).",
        _COLLECTED,
        notes={"server": "A host name, case-insensitive; one with no shares gives an empty list."},
        search={
            **_substring("name"),
            "match": "substring",
            "normalization": (
                "The term is read as /search reads it (the answer's interpretation says how). A "
                "plain name is a case-insensitive substring of the share name; a server "
                "(\\\\fs01) matches every share on it; \\\\fs01\\fin matches that "
                "server's shares whose name starts with fin; a SID names no share and matches "
                "none (q_note says so). The same predicate as the shares category of /search."
            ),
        },
    ),
    "/api/v1/shares/{share}/acl": Query(
        "keyset",
        "exact_visible",
        "ACL order (unordered entries last), then by entry key.",
        _COLLECTED,
    ),
    "/api/v1/shares/{share}/root-acl": Query(
        "keyset",
        "exact_visible",
        "ACL order (unordered entries last), then by entry key.",
        _COLLECTED,
    ),
    "/api/v1/simulations": Query(
        "keyset", "exact_visible", "Newest simulation first, then by simulation id (descending)."
    ),
    "/api/v1/simulations/{simulation_id}/evaluations": Query(
        "bounded", "absent", "Most recent evaluation first.", ({"pointer": "/*/complete"},)
    ),
    # Demo adapters (openapi.demo.json): unknown names refused (C8 for new routes).
    "/api/v1/demo/personas": Query(
        "none",
        "exact_visible",
        "The configured accounts' order; a visitor account, where set, is the first of them.",
        unknown_names="refused",
    ),
    "/api/v1/demo/scenarios": Query(
        "none",
        "exact_visible",
        "Scenarios, then investigations, then comparisons, each in the dataset's declared order.",
        unknown_names="refused",
    ),
}

_REQUEST_ID_HEADER: Final = {
    "description": (
        "This request's id (C6): a validated inbound X-Request-ID, else one ADG generated. "
        "The same value is in an error envelope's request_id and in ADG's log line."
    ),
    "schema": {"type": "string", "pattern": REQUEST_ID_PATTERN.pattern},
}


def document_request_ids(document: dict[str, Any]) -> None:
    """openapi-conventions §4/§10.9: every response documents ``X-Request-ID``. The error
    code catalogue (C5) goes beside it, so the web tier's code list is checked against it."""
    document["x-adg-error-codes"] = sorted(MESSAGES)
    document.setdefault("components", {})["headers"] = {"XRequestId": _REQUEST_ID_HEADER}
    reference = {"$ref": "#/components/headers/XRequestId"}
    for item in document.get("paths", {}).values():
        for operation in item.values():
            for response in operation.get("responses", {}).values():
                response.setdefault("headers", {})["X-Request-ID"] = dict(reference)


#: Operations that use the request engine (``app.state.database``) without the ``Session``
#: dependency. Every other operation reaches it through ``get_session`` or not at all.
#: Sign-out writes its revocation through ``database.session()`` and re-raises a failure
#: (app/auth/revocations.py), so a pool or statement timeout there is this 503 (B19 R3b).
DIRECT_ENGINE: Final = frozenset(
    {("get", "/api/v1/demo"), ("post", "/api/v1/demo/scans"), ("post", "/auth/dev/logout")}
)
_QUERY_TIMEOUT_TEXT: Final = f"query_timeout (C18): {MESSAGES['query_timeout']}"


def document_query_timeouts(document: dict[str, Any], routes: Iterable[Any]) -> None:
    """C18: every operation that can reach the request engine documents its 503 (a machine
    session's ceiling is longer, but it ends the same way)."""
    paths = document.get("paths", {})
    for context in iter_route_contexts(list(routes)):
        route = context.original_route
        if not isinstance(route, APIRoute) or not context.path_format:
            continue
        for method in sorted(m.lower() for m in route.methods or ()):
            operation = paths.get(context.path_format, {}).get(method)
            engine = (method, context.path_format) in DIRECT_ENGINE
            if operation is None or not (engine or _uses_session(route.dependant)):
                continue
            response = operation.setdefault("responses", {}).setdefault("503", {})
            response["description"] = _join(response.get("description"), _QUERY_TIMEOUT_TEXT)


def _uses_session(dependant: Dependant) -> bool:
    return dependant.call in SESSION_PROVIDERS or any(map(_uses_session, dependant.dependencies))


def declare(document: dict[str, Any], routes: Iterable[Any]) -> None:
    """Attach ``x-ebm-query`` to every operation in :data:`QUERIES` the document has."""
    read = _query_names(routes)
    schemas = document.get("components", {}).get("schemas", {})
    listings = _by_route(LISTINGS.values())
    unknown = set(listings) - set(QUERIES)
    if unknown:
        raise QueryTableError(f"sortable routes with no table entry: {sorted(unknown)}")
    for path, spec in QUERIES.items():
        operation = document.get("paths", {}).get(path, {}).get("get")
        if operation is None:
            continue  # a demo adapter in the production document, or the reverse
        parameters = [p for p in operation.get("parameters", []) if p.get("in") == "query"]
        documented = {p["name"] for p in parameters}
        if read.get(path) != documented:
            raise QueryTableError(
                f"{path}: the route reads {sorted(read.get(path, ()))} and the document "
                f"publishes {sorted(documented)}"
            )
        listing = listings.get(path)
        if (listing is not None) != ("sort" in documented):
            raise QueryTableError(
                f"{path}: `sort` is published if and only if a listing declares it"
            )
        named = set(spec.kinds) | set(spec.closed) | set(spec.notes)
        named |= {spec.search["param"]} if spec.search else set()
        if not named <= documented - PAGING:
            raise QueryTableError(f"{path}: the table names {sorted(named - documented)}")
        filters = []
        for parameter in parameters:
            name = parameter["name"]
            if name in PAGING:
                parameter.setdefault("description", _PAGING_TEXT[name])
                continue
            if listing is not None and name == "sort":
                parameter["description"] = _join(parameter.get("description"), _sort_text(listing))
                continue
            if spec.search and name == spec.search["param"]:
                parameter["description"] = _join(
                    parameter.get("description"), _search_text(spec.search)
                )
                continue
            kind, values, repeatable = _kind(parameter["schema"], schemas, spec, name)
            filters.append(_filter(name, kind, repeatable))
            parameter["description"] = _join(
                parameter.get("description"),
                _value_text(kind, values, repeatable, parameter["schema"], schemas),
                spec.notes.get(name),
            )
        operation["x-ebm-query"] = {
            "contract": "ebm.query/1",
            "paging": _paging(spec, parameters, listing),
            "unknown_names": spec.unknown_names,
            "filters": filters,
            "sort": None if listing is None else _sort(listing),
            "default_order": spec.order,
            "search": dict(spec.search) if spec.search else None,
            "incomplete_signals": [dict(signal) for signal in spec.signals],
        }
        operation["description"] = _join(
            operation.get("description"), _UNKNOWN_TEXT[spec.unknown_names]
        )


_UNKNOWN_TEXT: Final = {
    "ignored": "Query parameter names this operation does not read are ignored (C8).",
    "refused": "Any query parameter is refused with 422 (C8).",
}
_PAGING_TEXT: Final = {
    "limit": "Items per page.",
    "cursor": "next_cursor from the previous page, unmodified. A malformed one is refused "
    "with 422 invalid_cursor; so is one issued for another list, filter, sort or caller, "
    "and one whose position no longer exists (reason stale: start again at page 1).",
    "offset": "Items to skip. Give it or cursor, not both.",
}


def _query_names(routes: Iterable[Any]) -> dict[str, set[str]]:
    names: dict[str, set[str]] = {}
    # FastAPI 0.165 keeps included routers lazy; its route contexts carry the full path.
    for context in iter_route_contexts(list(routes)):
        route = context.original_route
        if isinstance(route, APIRoute) and "GET" in (route.methods or ()) and context.path_format:
            names[context.path_format] = _read(route.dependant)
    return names


def _read(dependant: Dependant) -> set[str]:
    """The query parameter names a route reads, its sub-dependencies' included."""
    found = {param.alias for param in dependant.query_params}
    for child in dependant.dependencies:
        found |= _read(child)
    return found


def _resolve(schema: Mapping[str, Any], schemas: Mapping[str, Any]) -> Mapping[str, Any]:
    branches = [b for b in schema.get("anyOf", [schema]) if b.get("type") != "null"]
    found = branches[0] if len(branches) == 1 else schema
    if "$ref" in found:
        found = schemas[found["$ref"].rsplit("/", 1)[-1]]
    return found


def _kind(
    schema: Mapping[str, Any], schemas: Mapping[str, Any], spec: Query, name: str
) -> tuple[Kind, tuple[str, ...], bool]:
    resolved = _resolve(schema, schemas)
    repeatable = resolved.get("type") == "array"
    if repeatable:
        resolved = _resolve(resolved["items"], schemas)
    if name in spec.closed:
        declared = spec.closed[name]
        values = declared if isinstance(declared, tuple) else tuple(m.value for m in declared)
        return "closed", tuple(str(v) for v in values), repeatable
    if name in spec.kinds:
        return spec.kinds[name], (), repeatable
    if "enum" in resolved:
        return "closed", tuple(str(v) for v in resolved["enum"]), repeatable
    if resolved.get("type") == "boolean":
        return "boolean", (), repeatable
    if resolved.get("type") in ("integer", "number") or resolved.get("format") == "date-time":
        return "range", (), repeatable
    pattern = resolved.get("pattern")
    if resolved.get("format") == "uuid" or (pattern and pattern != PRINTABLE_IDENTIFIER):
        return "pattern", (), repeatable
    return "open", (), repeatable


def _filter(name: str, kind: Kind, repeatable: bool) -> dict[str, Any]:
    declared: dict[str, Any] = {
        "name": name,
        "values": "pattern" if kind == "selector" else kind,
        "repeatable": repeatable,
        "restricted": False,  # ADG has no per-field visibility (design §8)
    }
    if kind in ("open", "pattern"):
        declared["no_match"] = "empty"
    return declared


def _value_text(
    kind: Kind,
    values: tuple[str, ...],
    repeatable: bool,
    schema: Mapping[str, Any],
    schemas: Mapping[str, Any],
) -> str:
    repeat = " Repeat it to match any of several." if repeatable else ""
    if kind == "closed":
        return f"One of: {', '.join(values)}. Any other value is refused with 422.{repeat}"
    if kind == "range":
        resolved = _resolve(schema, schemas)
        low, high = resolved.get("minimum"), resolved.get("maximum")
        if low is not None and high is not None:
            return f"From {low} to {high}; outside that range is refused with 422."
        if low is not None:
            return f"At least {low}; anything lower is refused with 422."
        return "A malformed value is refused with 422."
    if kind == "selector":
        return "A malformed value is refused with 422; one that names nothing answers 404."
    if kind == "pattern":
        return (
            "A malformed value is refused with 422; a well-formed value that matches nothing "
            f"returns an empty list.{repeat}"
        )
    if kind == "open":
        return f"A value that matches nothing returns an empty list.{repeat}"
    return ""


def _search_text(search: Mapping[str, Any]) -> str:
    cap = search["cap"]
    capped = (
        f" At most {cap['limit']} hits per {cap['per']}; {cap['signal']} names a category "
        "that had more."
        if cap
        else ""
    )
    return (
        f"Search ({search['match']} match on {', '.join(search['fields'])}). "
        f"{search['normalization']} Enforced length {search['min_length']} to "
        f"{search['max_length']} characters; a term outside it is refused with 422.{capped}"
    )


@dataclass(frozen=True)
class _Sortable:
    """What one route declares: the keys of every list the route can answer, in order.

    A route that answers more than one list (``scope=direct`` or ``effective``; the four
    categories of a search) publishes the union of their keys under the first one's default;
    each list refuses, with its own allowed keys, a key it does not have (``invalid_sort``).
    """

    sort_names: tuple[str, ...]
    default: str
    sorts: Mapping[str, Any]


def _by_route(declared: Iterable[Declared]) -> dict[str, _Sortable]:
    groups: dict[str, list[Declared]] = {}
    for item in declared:
        groups.setdefault(item.route, []).append(item)
    merged: dict[str, _Sortable] = {}
    for route, items in groups.items():
        sorts: dict[str, Any] = {}
        for item in items:
            for name, key in item.sorts.items():
                sorts.setdefault(name, key)
        merged[route] = _Sortable(tuple(sorts), items[0].default, sorts)
    return merged


def _sort(listing: _Sortable) -> dict[str, Any]:
    """ebm.query/1 ``sort``: one key, ``-`` for descending, missing values last either way."""
    return {
        "param": "sort",
        "direction": "minus_prefix",
        "keys": list(listing.sort_names),
        "default": listing.default,
        "tiebreak": "the record key, in the sort's direction",
        "nulls": "last",
    }


def _sort_text(listing: _Sortable) -> str:
    orders = "; ".join(
        f"{key.name}: {key.order}" for key in listing.sorts.values() if key.order != "typed"
    )
    return (
        f"One of: {', '.join(listing.sort_names)}; a leading '-' reverses it. Default: "
        f"{listing.default}. A missing value sorts last in both directions, and equal values "
        "are ordered by the record key. Any other value is refused with 422 invalid_sort."
        + (
            f" Documented orders (presentation only, never a risk or privilege order) -- {orders}."
            if orders
            else ""
        )
    )


def _paging(
    spec: Query, parameters: list[dict[str, Any]], listing: _Sortable | None
) -> dict[str, Any]:
    limit = next((p["schema"] for p in parameters if p["name"] == "limit"), None)
    if limit is not None:
        branch = next(b for b in limit.get("anyOf", [limit]) if b.get("type") == "integer")
        default, maximum = limit.get("default") or spec.limit_default, branch.get("maximum")
    else:
        default = maximum = None
    return {
        "style": spec.style,
        "limit_default": default,
        "limit_max": maximum,
        # A sortable list's cursor is bound to its route, filters, sort, caller and caller's
        # capability set (app.listing); every other list's cursor is an unbound position (E9).
        "cursor_binding": (
            list(CURSOR_BINDING) if listing is not None and spec.style != "bounded" else []
        ),
        "total": spec.total,
    }


def _join(*parts: str | None) -> str:
    return " ".join(part.strip() for part in parts if part and part.strip())
