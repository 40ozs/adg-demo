"""L3: the committed OpenAPI documents against openapi-conventions.md §10.

Item 4 (every accepted query parameter documented) holds by construction: FastAPI generates
the parameters from the same signatures that parse them. Item 7 (no path, method or
operationId renamed or removed) is checked against the operations of the accepted baseline
c4d6a67, frozen in ``data/openapi-baseline-c4d6a67.json``.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from app import OPENAPI_VERSION
from app.api import DEMO_PUBLIC_PATHS, PUBLIC_PATHS
from app.api.errors import MESSAGES, REQUEST_ID_PATTERN
from app.contracts.ebm import COMPONENTS, DESCRIPTION_OVERRIDES, READINESS, schemas
from app.contracts.openapi import DEMO_SNAPSHOT_PATH, SNAPSHOT_PATH
from app.contracts.query import PAGING
from tests.support.ebm import errors

#: contracts.md adapter routes ADG serves -> the component §8 names. Demo-only ones are in
#: the demo document.
ADAPTER_ROUTES = {
    "/api/v1/demo/info": "EbmRuntimeInfo",
    "/api/v1/demo/capabilities": "EbmDemoCapabilities",
    "/api/v1/explanations/access": "EbmExplanation",
    "/api/v1/explanations/risk-findings/{key}": "EbmExplanation",
    "/api/v1/explanations/governance-items/{item_id}": "EbmExplanation",
}
DEMO_ADAPTER_ROUTES = {
    "/api/v1/demo/personas": "EbmPersonaList",
    "/api/v1/demo/scenarios": "EbmScenarioList",
    "/api/v1/demo/scenarios/{scenario_id}": "EbmScenario",
}


BASELINE = Path(__file__).with_name("data") / "openapi-baseline-c4d6a67.json"


def _load(path: Any) -> dict[str, Any]:
    document: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return document


DOCUMENTS = {"production": _load(SNAPSHOT_PATH), "demo": _load(DEMO_SNAPSHOT_PATH)}


def _differences(a: Any, b: Any, path: tuple[str, ...]) -> list[tuple[str, ...]]:
    """Every path at which two JSON documents differ (a key on one side only counts)."""
    if isinstance(a, dict) and isinstance(b, dict):
        found: list[tuple[str, ...]] = []
        for key in sorted(set(a) | set(b)):
            if key not in a or key not in b:
                found.append((*path, key))
            else:
                found += _differences(a[key], b[key], (*path, key))
        return found
    return [] if a == b else [path]


def _operations(document: dict[str, Any]) -> list[tuple[str, str, dict[str, Any]]]:
    return [
        (path, method, operation)
        for path, item in document["paths"].items()
        for method, operation in item.items()
    ]


@pytest.mark.parametrize("name", DOCUMENTS)
class TestConventions:
    def test_version(self, name: str) -> None:
        assert DOCUMENTS[name]["openapi"] == "3.1.0"
        # versioning-policy §3: semver, a minor per additive release (0.2.0 B08, 0.3.0 B17).
        assert DOCUMENTS[name]["info"]["version"] == OPENAPI_VERSION == "0.3.0"

    def test_nothing_in_the_baseline_was_renamed_or_removed(self, name: str) -> None:
        snapshot = {"production": "openapi.json", "demo": "openapi.demo.json"}[name]
        operations = json.loads(BASELINE.read_text("utf-8"))["operations"][snapshot]
        baseline = {tuple(op) for op in operations}
        current = {
            (path, method, operation.get("operationId"))
            for path, method, operation in _operations(DOCUMENTS[name])
        }
        assert baseline and not baseline - current, sorted(baseline - current)

    def test_embedded_components_equal_the_vendored_schemas(self, name: str) -> None:
        found = DOCUMENTS[name]["components"]["schemas"]
        for component, (schema, pointer) in COMPONENTS.items():
            if component not in found:
                continue
            expected = copy.deepcopy(schemas()[schema])
            expected.pop("$schema", None)
            expected = expected["$defs"][pointer] if pointer else expected
            # The declared exception (A-6): ADG's own words for a few description strings,
            # and nothing else. Every other keyword is compared as before.
            for path, text in DESCRIPTION_OVERRIDES.get(component, {}).items():
                node = expected
                for key in path:
                    node = node[key]
                node["description"] = text
            assert found[component] == expected

    def test_only_the_declared_description_strings_differ_from_the_vendored_schemas(
        self, name: str
    ) -> None:
        """What differs from the vendored file, found by a walk and not by the table above:
        exactly the declared paths, and at each of them only a ``description`` string."""
        found = DOCUMENTS[name]["components"]["schemas"]
        for component, (schema, pointer) in COMPONENTS.items():
            if component not in found:
                continue
            vendored = copy.deepcopy(schemas()[schema])
            vendored.pop("$schema", None)
            vendored = vendored["$defs"][pointer] if pointer else vendored
            differing = _differences(vendored, found[component], ())
            declared = {(*path, "description") for path in DESCRIPTION_OVERRIDES.get(component, {})}
            assert set(differing) <= declared, (component, sorted(set(differing) - declared))
            assert all(path[-1] == "description" for path in differing), component

    def test_the_persona_wording_says_what_adg_does(self, name: str) -> None:
        """A-6: a persona entry labels a real account; with passwordless_demo it is a real
        session with the listed roles. The shared ``presentation_only: const true`` stays."""
        found = DOCUMENTS[name]["components"]["schemas"]
        if "EbmPersona" not in found:
            return
        persona = found["EbmPersona"]
        assert persona["properties"]["presentation_only"]["const"] is True
        assert persona["required"] == schemas()["persona"]["required"]
        for text in (
            persona["description"],
            persona["properties"]["presentation_only"]["description"],
            found["EbmPersonaList"]["properties"]["notice"]["description"],
        ):
            assert "real" in text and "grants nothing" in text
            assert "fictional" not in text and "presentation state only" not in text
        assert "passwordless_demo" in persona["description"]

    def test_every_urn_reference_resolves_to_an_embedded_component(self, name: str) -> None:
        """§8: the embedded schemas plus every schema they reference, resolvable by ``$id``."""
        found = DOCUMENTS[name]["components"]["schemas"]
        ids = {schema.get("$id") for schema in found.values()}
        refs: set[str] = set()

        def collect(node: Any) -> None:
            if isinstance(node, dict):
                ref = node.get("$ref")
                if isinstance(ref, str) and ref.startswith("urn:"):
                    refs.add(ref.split("#", 1)[0])
                for value in node.values():
                    collect(value)
            elif isinstance(node, list):
                for value in node:
                    collect(value)

        collect(DOCUMENTS[name])
        assert refs, "no urn: reference found; the walk is broken"
        assert not refs - ids, sorted(refs - ids)

    def test_every_error_response_is_the_envelope(self, name: str) -> None:
        raw = json.dumps(DOCUMENTS[name])
        assert "HTTPValidationError" not in raw
        assert '"nullable"' not in raw
        for path, method, operation in _operations(DOCUMENTS[name]):
            for status, response in operation.get("responses", {}).items():
                if status[0] not in "45" or (path, method, status) == READINESS:
                    continue
                schema = response["content"]["application/json"]["schema"]
                assert schema == {"$ref": "#/components/schemas/EbmError"}, (path, status)

    def test_security(self, name: str) -> None:
        document = DOCUMENTS[name]
        assert set(document["components"]["securitySchemes"]) == {"bearer", "collectorKey"}
        for path, _, operation in _operations(document):
            if path in PUBLIC_PATHS | DEMO_PUBLIC_PATHS:
                assert operation["security"] == [], path
            else:
                assert {"bearer": []} in operation["security"], path


@pytest.mark.parametrize(
    ("name", "routes"),
    [("production", ADAPTER_ROUTES), ("demo", DEMO_ADAPTER_ROUTES)],
)
def test_adapter_routes_reference_their_component(name: str, routes: dict[str, str]) -> None:
    for path, component in routes.items():
        response = DOCUMENTS[name]["paths"][path]["get"]["responses"]["200"]
        schema = response["content"]["application/json"]["schema"]
        assert schema == {"$ref": f"#/components/schemas/{component}"}, path


# --- §4 / §10.8 / §10.9 (ebm-contracts 1.1.0, B17) -------------------------------------------


def _query_parameters(operation: dict[str, Any]) -> list[dict[str, Any]]:
    return [p for p in operation.get("parameters", []) if p.get("in") == "query"]


@pytest.mark.parametrize("name", DOCUMENTS)
class TestQueryDeclarations:
    def test_every_declaration_is_schema_valid(self, name: str) -> None:
        declared = [
            (path, operation["x-ebm-query"])
            for path, method, operation in _operations(DOCUMENTS[name])
            if "x-ebm-query" in operation
        ]
        assert declared
        for path, declaration in declared:
            assert not errors("query-capabilities", declaration), path

    def test_every_paged_or_search_operation_is_declared(self, name: str) -> None:
        """§10.8: a paging or search parameter makes an operation a collection or search."""
        for path, method, operation in _operations(DOCUMENTS[name]):
            names = {p["name"] for p in _query_parameters(operation)}
            if method == "get" and names & (PAGING | {"q"}):
                assert "x-ebm-query" in operation, path

    def test_the_declared_names_equal_the_documented_parameters(self, name: str) -> None:
        """§10.8: filter, sort and search names equal the query parameters minus paging."""
        for path, _, operation in _operations(DOCUMENTS[name]):
            declaration = operation.get("x-ebm-query")
            if declaration is None:
                continue
            names = [f["name"] for f in declaration["filters"]]
            if declaration["search"] is not None:
                names.append(declaration["search"]["param"])
            sort = declaration["sort"]
            if sort is not None:  # a sortable list names its one sort parameter (UIUXSEQ-01)
                names.append(sort["param"])
                assert sort["direction"] == "minus_prefix", path
                assert sort["default"].lstrip("-") in sort["keys"], path
                assert len(sort["keys"]) == len(set(sort["keys"])), path
                assert sort["nulls"] == "last", path
            assert len(names) == len(set(names)), path
            documented = {p["name"] for p in _query_parameters(operation)} - PAGING
            assert set(names) == documented, path

    def test_paging_agrees_with_the_parameters(self, name: str) -> None:
        for path, _, operation in _operations(DOCUMENTS[name]):
            declaration = operation.get("x-ebm-query")
            if declaration is None:
                continue
            paging = declaration["paging"]
            parameters = {p["name"]: p for p in _query_parameters(operation)}
            paged = paging["style"] in ("keyset", "offset")
            assert ("cursor" in parameters) == paged, path
            if declaration["sort"] is None:
                assert paging["cursor_binding"] == [], path  # unbound position cursors (E9)
            elif paging["style"] == "bounded":  # sorted, then cut to a cap: no cursor to bind
                assert paging["cursor_binding"] == [], path
            else:  # a sortable list's cursor is bound to what it was issued for
                assert paging["cursor_binding"] == ["list", "query", "caller", "role_set", "sort"]
                assert paged, path
            limit = parameters.get("limit")
            if limit is None:
                assert paging["limit_default"] is paging["limit_max"] is None, path
            else:
                schema = next(b for b in limit["schema"].get("anyOf", [limit["schema"]]))
                assert paging["limit_max"] == schema["maximum"], path

    def test_the_description_states_the_unknown_name_policy(self, name: str) -> None:
        texts = {
            "ignored": "Query parameter names this operation does not read are ignored (C8).",
            "refused": "Any query parameter is refused with 422 (C8).",
        }
        for path, _, operation in _operations(DOCUMENTS[name]):
            declaration = operation.get("x-ebm-query")
            if declaration is not None:
                policy = declaration["unknown_names"]
                assert operation["description"].endswith(texts[policy]), path
                assert policy == ("refused" if path in DEMO_ADAPTER_ROUTES else "ignored"), path

    def test_every_query_parameter_is_described(self, name: str) -> None:
        """§4 (1.1.0): each query parameter has a description."""
        for path, method, operation in _operations(DOCUMENTS[name]):
            for parameter in _query_parameters(operation):
                assert parameter.get("description"), f"{method} {path} {parameter['name']}"

    def test_every_response_documents_the_request_id(self, name: str) -> None:
        """§10.9: every response, errors and readiness included (C6 exempts none here)."""
        header = DOCUMENTS[name]["components"]["headers"]["XRequestId"]
        assert header["schema"] == {"type": "string", "pattern": REQUEST_ID_PATTERN.pattern}
        for path, method, operation in _operations(DOCUMENTS[name]):
            for status, response in operation["responses"].items():
                assert response["headers"]["X-Request-ID"] == {
                    "$ref": "#/components/headers/XRequestId"
                }, f"{method} {path} {status}"


#: The operations that never reach the request engine, so cannot answer 503 query_timeout.
#: Why each one cannot is checked against the routes in test_ebm_contracts.py
#: (TestTheQueryTimeoutIsDocumented).
NO_DATABASE = {
    "production": {
        ("get", "/health/live"),
        ("get", "/health/ready"),  # its 503 is the readiness body; probe errors are caught
        ("get", "/version"),
        ("get", "/runtime"),
        ("get", "/api/v1/demo/info"),
        ("get", "/api/v1/demo/capabilities"),
        ("get", "/auth/config"),
        ("get", "/auth/me"),
        ("post", "/auth/dev/login"),
        ("get", "/api/v1/risks/rules"),
        ("get", "/api/v1/simulations/vocabulary"),
    },
    "demo": {
        ("get", "/api/v1/demo/personas"),
        ("get", "/api/v1/demo/scenarios"),
        ("get", "/api/v1/demo/scenarios/{scenario_id}"),
    },
}


#: The operations whose 503 can also be service_unavailable: the demo dataset cannot load
#: (D-25 R1, B19). Checked both ways, so an undeclared or a stray one fails.
SERVICE_UNAVAILABLE = {
    "production": set(),
    "demo": {("get", "/api/v1/demo"), ("post", "/api/v1/demo/scans")},
}


@pytest.mark.parametrize("name", DOCUMENTS)
def test_every_operation_that_reaches_the_database_documents_its_503(name: str) -> None:
    """C18 (B17): 503 query_timeout, with the handler's own text, wherever it can happen."""
    without = set()
    unavailable = set()
    for path, method, operation in _operations(DOCUMENTS[name]):
        response = operation["responses"].get("503")
        if response is None or (path, method, "503") == READINESS:
            without.add((method, path))
            continue
        assert response["description"].endswith(MESSAGES["query_timeout"]), (method, path)
        assert "query_timeout" in response["description"], (method, path)
        assert response["content"] == {
            "application/json": {"schema": {"$ref": "#/components/schemas/EbmError"}}
        }, (method, path)
        if response["description"].startswith("service_unavailable (C5): "):
            unavailable.add((method, path))
    assert without == NO_DATABASE[name]
    assert unavailable == SERVICE_UNAVAILABLE[name]


#: GETs whose answer holds a list but which are not collections (C17 declares collections and
#: searches). Review m3: a new GET whose answer holds a list fails the build until it is either
#: declared in app/contracts/query.py or named here with the reason.
_ONE_OBJECT = "one object's detail; its lists are parts of that object"
_ONE_ANSWER = "one computed answer about one subject, bounded and labelled by the answer itself"
_STATUS = "a status, policy or configuration view"
NOT_COLLECTIONS = {
    "production": {
        "/api/v1/access/explain": _ONE_ANSWER,
        "/api/v1/access/principals/{identifier}/resources/{resource}": _ONE_ANSWER,
        "/api/v1/access/paths/principals/{identifier}/resources/{resource}": _ONE_ANSWER,
        "/api/v1/alerts/deliveries": _STATUS,
        # Coordinator decision (R2): compare is an operation (C10 operation member), not a
        # collection, so it carries no x-ebm-query.
        "/api/v1/changes/compare": "an operation (C10), not a collection",
        "/api/v1/changes/impact": _ONE_ANSWER,
        "/api/v1/collection/coverage": _STATUS,
        "/api/v1/collection/status": _STATUS,
        "/api/v1/demo/capabilities": _STATUS,
        "/api/v1/explanations/access": _ONE_ANSWER,
        "/api/v1/explanations/governance-items/{item_id}": _ONE_OBJECT,
        "/api/v1/explanations/risk-findings/{key}": _ONE_OBJECT,
        "/api/v1/governance/campaigns/{campaign_id}": _ONE_OBJECT,
        "/api/v1/governance/campaigns/{campaign_id}/status": _STATUS,
        "/api/v1/governance/campaigns/{campaign_id}/verification": _ONE_ANSWER,
        "/api/v1/governance/items/{item_id}": _ONE_OBJECT,
        "/api/v1/governance/items/{item_id}/context": _ONE_ANSWER,
        "/api/v1/principals/{identifier}": _ONE_OBJECT,
        "/api/v1/principals/{identifier}/membership-paths": _ONE_ANSWER,
        "/api/v1/remediation/execution-policy": _STATUS,
        "/api/v1/remediation/{plan_id}": _ONE_OBJECT,
        "/api/v1/risks/findings/{key}": _ONE_OBJECT,
        "/api/v1/risks/summary": _STATUS,
        "/api/v1/scan-runs/{run_id}": _ONE_OBJECT,
        "/api/v1/simulations/vocabulary": _STATUS,
        "/api/v1/simulations/{simulation_id}": _ONE_OBJECT,
        "/api/v1/simulations/{simulation_id}/export": _ONE_OBJECT,
        "/auth/config": _STATUS,
        "/auth/me": _STATUS,
        "/health/ready": _STATUS,
    },
    "demo": {
        "/api/v1/demo": _STATUS,
        "/api/v1/demo/scenarios/{scenario_id}": _ONE_OBJECT,
    },
}


def _holds_a_list(schema: dict[str, Any], schemas: dict[str, Any], depth: int = 0) -> bool:
    """An array at the top, in a property, or in a property of an object a property refers to
    (delta review nit 2: one ``$ref`` further than before). Limit: nesting below that is not
    walked, so a list three objects deep would need naming here by hand."""
    if "$ref" in schema:
        schema = schemas.get(schema["$ref"].rsplit("/", 1)[-1], {})
    if schema.get("type") == "array":
        return True
    if depth == 2:
        return False
    branches = [*schema.get("anyOf", ()), *schema.get("properties", {}).values()]
    return any(_holds_a_list(branch, schemas, depth + 1) for branch in branches)


@pytest.mark.parametrize("name", DOCUMENTS)
def test_every_get_that_answers_with_a_list_is_declared_or_named(name: str) -> None:
    """Review m3: the paging-parameter check cannot see an unpaged list such as a plan's audit."""
    document = DOCUMENTS[name]
    schemas = document["components"]["schemas"]
    undeclared = set()
    for path, method, operation in _operations(document):
        if method != "get" or "x-ebm-query" in operation:
            continue
        content = operation["responses"].get("200", {}).get("content", {})
        schema = content.get("application/json", {}).get("schema", {})
        if _holds_a_list(schema, schemas):
            undeclared.add(path)
    assert undeclared == set(NOT_COLLECTIONS[name])
