"""The vendored shared contract schemas (``ebm-contracts``) and their place in OpenAPI.

``backend/vendor/ebm-contracts/`` holds a verbatim copy of the coordinator's frozen
``b01/schemas`` with ``EBM_CONTRACTS.lock`` (contract-test-spec.md §2): the source commit and
the SHA-256 of every file's bytes as stored in git. :func:`schemas` refuses to read a copy
that differs from the lock.

:func:`decorate` applies openapi-conventions.md to the generated document, in code (the
document is never hand-edited): the adapter routes' vendored schemas are embedded under
``components.schemas`` as ``Ebm*`` with ``$id`` kept and ``$schema`` dropped (§8); every
documented 4xx/5xx except readiness 503 references ``EbmError`` and FastAPI's
``HTTPValidationError`` is gone (§3); and the real security schemes are declared (§6).
"""

from __future__ import annotations

import copy
import hashlib
import json
import pathlib
from functools import cache
from typing import Any, Final

__all__ = ["COMPONENTS", "LOCK_PATH", "VENDOR_DIR", "decorate", "lock", "schemas"]

VENDOR_DIR: Final = pathlib.Path(__file__).resolve().parents[2] / "vendor" / "ebm-contracts"
LOCK_PATH: Final = VENDOR_DIR / "EBM_CONTRACTS.lock"

#: OpenAPI component name -> (vendored schema, JSON pointer inside it or "").
COMPONENTS: Final[dict[str, tuple[str, str]]] = {
    "EbmRuntimeInfo": ("runtime-info", ""),
    "EbmDemoCapabilities": ("capabilities", ""),
    "EbmPersona": ("persona", ""),
    "EbmPersonaList": ("persona", "list"),
    "EbmScenario": ("scenario", ""),
    "EbmScenarioList": ("scenario", "list"),
    "EbmEntityReference": ("entity-reference", ""),
    "EbmEvidenceRef": ("evidence-ref", ""),
    "EbmPaginationMeta": ("pagination-meta", ""),
    "EbmError": ("error-envelope", ""),
    "EbmOperationStatus": ("operation-status", ""),
    "EbmExplanation": ("explanation", ""),
}
#: The one 4xx/5xx answer whose body is not the error envelope (C5 carve-out (a)).
READINESS: Final = ("/health/ready", "get", "503")


class ContractsError(RuntimeError):
    """The vendored schemas are missing or differ from EBM_CONTRACTS.lock."""


@cache
def lock() -> dict[str, Any]:
    document: dict[str, Any] = json.loads(LOCK_PATH.read_text(encoding="utf-8"))
    return document


@cache
def schemas() -> dict[str, dict[str, Any]]:
    """Every vendored ``<name>.schema.json`` by name, verified against the lock first."""
    for name, digest in lock()["files"].items():
        path = VENDOR_DIR / name
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ContractsError(f"{name} is missing or differs from EBM_CONTRACTS.lock")
    return {
        name.removesuffix(".schema.json"): json.loads((VENDOR_DIR / name).read_text("utf-8"))
        for name in lock()["files"]
        if name.endswith(".schema.json") and "/" not in name
    }


def _component(name: str, pointer: str) -> dict[str, Any]:
    schema = copy.deepcopy(schemas()[name])
    schema.pop("$schema", None)
    return schema if not pointer else schema["$defs"][pointer]


def decorate(document: dict[str, Any], public_paths: frozenset[str]) -> dict[str, Any]:
    """Apply openapi-conventions.md §3, §6 and §8 to ``document`` in place; return it."""
    components = document.setdefault("components", {})
    found = components.setdefault("schemas", {})
    for component, (name, pointer) in COMPONENTS.items():
        found[component] = _component(name, pointer)
    found.pop("HTTPValidationError", None)
    found.pop("ValidationError", None)
    error = {"application/json": {"schema": {"$ref": "#/components/schemas/EbmError"}}}

    components["securitySchemes"] = {
        "bearer": {"type": "http", "scheme": "bearer"},
        "collectorKey": {"type": "apiKey", "in": "header", "name": "X-ADG-Collector-Key"},
    }
    for path, item in document.get("paths", {}).items():
        for method, operation in item.items():
            for status, response in operation.get("responses", {}).items():
                if status[0] in "45" and (path, method, status) != READINESS:
                    response["content"] = copy.deepcopy(error)
            if path in public_paths:
                operation["security"] = []
                continue
            headers = {
                parameter["name"].lower()
                for parameter in operation.get("parameters", [])
                if parameter.get("in") == "header"
            }
            operation["security"] = [{"bearer": []}] + (
                [{"collectorKey": []}] if "x-adg-collector-key" in headers else []
            )
    return document
