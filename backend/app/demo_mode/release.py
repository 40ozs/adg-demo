"""The exported demo release record a demo deployment is built from (B01 C4 ``release``).

The synthetic-enterprise exporter writes ``demo-release.json`` (schema
``genesee-press-demo-release/1``) into the adg-demo repository. A deployment of that release
points ``ADG_DEMO_RELEASE_RECORD`` at it; ``/api/v1/demo/info`` copies the record's identity
from it, and reports ``mode: demo`` only then (C1). The record is read as committed bytes and
never rewritten; its digest is of those bytes.
"""

from __future__ import annotations

import functools
import hashlib
import json
import pathlib
import re
from dataclasses import dataclass
from typing import Final

from app import build_info

__all__ = ["DemoRelease", "DemoReleaseError", "load_release", "require_release_build"]

SCHEMA: Final = "genesee-press-demo-release/1"
EXPORTER_REPOSITORY: Final = "40ozs/synthetic-enterprise"
#: The formats ebm-contracts runtime-info gives these fields (``$defs/release``).
RELEASE_ID: Final = re.compile(r"^[a-z0-9][a-z0-9.-]{0,127}$")
SHA40: Final = re.compile(r"^[0-9a-f]{40}$")
SHA256: Final = re.compile(r"^[0-9a-f]{64}$")


class DemoReleaseError(ValueError):
    """The configured release record is missing or is not an ADG release record."""


@dataclass(frozen=True, slots=True)
class DemoRelease:
    release_id: str
    exporter_tool_sha256: str
    canonical_source_revision: str
    release_record_sha256: str


@functools.cache
def load_release(path: str) -> DemoRelease:
    file = pathlib.Path(path)
    try:
        raw = file.read_bytes()
        record = json.loads(raw)
        exporter = record["exporter"]
        if record["schema"] != SCHEMA or record["application"] != "adg":
            raise DemoReleaseError(f"{file.name} is not an ADG {SCHEMA} record.")
        if exporter["repository"] != EXPORTER_REPOSITORY:
            raise DemoReleaseError(
                f"{file.name} was not written by the {EXPORTER_REPOSITORY} exporter."
            )
        release = DemoRelease(
            release_id=record["release_id"],
            exporter_tool_sha256=exporter["tool_sha256"],
            canonical_source_revision=record["application_upstream_sha"],
            release_record_sha256=hashlib.sha256(raw).hexdigest(),
        )
        for name, value, pattern in (
            ("release_id", release.release_id, RELEASE_ID),
            ("exporter.tool_sha256", release.exporter_tool_sha256, SHA256),
            ("application_upstream_sha", release.canonical_source_revision, SHA40),
        ):
            if not isinstance(value, str) or not pattern.fullmatch(value):
                raise DemoReleaseError(f"{file.name}: {name} is not a valid value ({value!r}).")
        return release
    except (OSError, ValueError, KeyError, TypeError) as error:
        if isinstance(error, DemoReleaseError):
            raise
        raise DemoReleaseError(
            f"ADG_DEMO_RELEASE_RECORD={path!r} is not a readable demo release record."
        ) from error


def require_release_build(path: str) -> DemoRelease:
    """Startup check for a deployment of an exported release (C4): the record is valid and
    this build was made from the commit it names. ``source_revision`` is then reported from
    the build alone, so a mismatched image refuses to start instead of reporting the record's
    commit as its own."""
    release = load_release(path)
    built = build_info.source_revision()
    if built != release.canonical_source_revision:
        raise DemoReleaseError(
            f"This build's source revision is {built or 'unknown (no app/_build_info.py)'}; "
            f"the release record names {release.canonical_source_revision}. Build the image "
            "from that commit and run `python -m app.build_info <sha>` in it."
        )
    return release
