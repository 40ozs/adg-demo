"""Build-time facts the server may not derive at runtime (B01 C4, OQ-B01-13).

An image build writes ``app/_build_info.py`` (``python -m app.build_info <source sha>
[<demo repository sha>]``). A checkout has no such file, so ``source_revision`` is null in
development: it is never read from a working tree, ``git`` or the environment at runtime.
"""

from __future__ import annotations

import importlib
import pathlib
import re
import sys
from typing import Final

__all__ = ["demo_repo_revision", "source_revision", "write"]

SHA40: Final = re.compile(r"^[0-9a-f]{40}$")
MODULE: Final = "app._build_info"
PATH: Final = pathlib.Path(__file__).with_name("_build_info.py")


def _value(name: str) -> str | None:
    try:
        module = importlib.import_module(MODULE)
    except ModuleNotFoundError:
        return None
    value = getattr(module, name, None)
    if value is not None and not (isinstance(value, str) and SHA40.match(value)):
        raise ValueError(f"{PATH.name}: {name} must be a 40-hex commit or None, not {value!r}")
    return value


def source_revision() -> str | None:
    """The canonical ADG commit this build was made from, or None when not known."""
    return _value("SOURCE_REVISION")


def demo_repo_revision() -> str | None:
    """The adg-demo repository commit a demo build was made from, or None."""
    return _value("DEMO_REPO_REVISION")


def write(source: str, demo: str | None = None) -> pathlib.Path:
    for value in (source, demo):
        if value is not None and not SHA40.match(value):
            raise ValueError(f"not a 40-hex commit: {value!r}")
    PATH.write_text(
        f"SOURCE_REVISION = {source!r}\nDEMO_REPO_REVISION = {demo!r}\n", encoding="utf-8"
    )
    return PATH


if __name__ == "__main__":  # pragma: no cover - build entry point
    print(f"Wrote {write(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)}")
