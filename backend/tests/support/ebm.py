"""Validating against the vendored ebm-contracts schemas (contract-test-spec.md §2, §4).

One ``referencing.Registry`` holds every vendored schema by its ``$id`` URN, and the format
checker enforces RFC 3339 ``date-time`` with the standard library -- the same checker as the
source set's ``check_examples.py``, because the approved package cache has no
``rfc3339-validator`` and ``jsonschema`` silently accepts any string without one.
"""

from __future__ import annotations

import datetime
import re
from typing import Any

from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource

from app.contracts.ebm import schemas

__all__ = ["FORMATS", "errors", "validator"]

FORMATS = FormatChecker()
_RFC3339 = re.compile(r"^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$")


@FORMATS.checks("date-time", raises=ValueError)
def _is_datetime(value: object) -> bool:
    if not isinstance(value, str):
        return True
    if not _RFC3339.match(value):
        raise ValueError(f"not RFC 3339: {value!r}")
    datetime.datetime.fromisoformat(value.upper().replace("Z", "+00:00"))  # rejects Feb 30
    return True


def _registry() -> Registry:
    return Registry().with_resources(
        (schema["$id"], Resource.from_contents(schema)) for schema in schemas().values()
    )


def validator(target: str) -> Draft202012Validator:
    """``target`` is ``<schema>`` or ``<schema>.<$defs name>`` (``persona.list``)."""
    name, _, pointer = target.partition(".")
    ref = schemas()[name]["$id"] + (f"#/$defs/{pointer}" if pointer else "")
    return Draft202012Validator({"$ref": ref}, registry=_registry(), format_checker=FORMATS)


def errors(target: str, instance: Any) -> list[str]:
    return [error.message for error in validator(target).iter_errors(instance)]
