"""Opaque cursors and the page envelope every list endpoint returns.

Two pagination styles, because the two kinds of result page differently and pretending
otherwise would be a lie about what the cursor guarantees:

* **Keyset** for direct listings straight out of an index (``after`` the last key seen).
  A group's membership changes while it is being paged; an offset would skip or repeat
  rows across pages, and in an audit tool a skipped member is a missed finding.
* **Offset** for recursive results, which are computed as one bounded traversal and then
  sliced. The traversal is re-run per page, so a change between pages can still shift the
  result — the response says so through its ``traversal`` block rather than implying a
  stability it does not have.

Cursors are base64url-encoded JSON, not signed. They are a position, not a capability: the
value they carry is a key the caller already has, so forging one grants nothing that the
same request without a cursor would not.
"""

from __future__ import annotations

import base64
import binascii
import json
from typing import Any, Final, Literal

from pydantic import BaseModel, Field, model_validator

from app.listing import InvalidCursor

__all__ = [
    "DEFAULT_LIMIT",
    "MAX_LIMIT",
    "InvalidCursor",
    "OffsetPageInfo",
    "PageInfo",
    "decode_keyset_cursor",
    "decode_offset_cursor",
    "encode_keyset_cursor",
    "encode_offset_cursor",
    "normalize_limit",
    "offset_start",
]

DEFAULT_LIMIT: Final = 100
MAX_LIMIT: Final = 500

_KEYSET: Final = "k"
_OFFSET: Final = "o"


class PageInfo(BaseModel):
    """Where a caller is in a list, and how to continue."""

    limit: int = Field(description="Maximum items this page could contain.")
    has_more: bool = Field(description="Whether more items exist beyond this page.")
    next_cursor: str | None = Field(
        default=None,
        description="Pass back as ?cursor= to fetch the next page. Null on the last page.",
    )
    total: int | None = Field(
        default=None,
        description=(
            "Number of items across all pages, when the endpoint can count them cheaply; "
            "total_kind says how far to trust it. Null means not counted, never zero."
        ),
    )
    total_kind: Literal["exact", "lower_bound", "none"] = Field(
        default="none",
        description=(
            "exact: total is the whole size of the set. lower_bound: a bounded traversal or "
            "enumeration stopped at a limit (truncation names it); there may be more, so no "
            "page count may be shown. none: not counted. Defaults to exact when a total is "
            "given and none otherwise."
        ),
    )
    truncation: str | None = Field(
        default=None, description="What stopped a lower_bound count, when total_kind says so."
    )

    @model_validator(mode="after")
    def _kind_follows_total(self) -> PageInfo:
        if "total_kind" not in self.model_fields_set:
            self.total_kind = "exact" if self.total is not None else "none"
        return self


class OffsetPageInfo(PageInfo):
    """:class:`PageInfo` for a list that also accepts a numeric ``offset`` (the remediation
    lists, B17): where this page starts, beside the cursor that continues it."""

    offset: int = Field(ge=0, description="Index of this page's first item in the whole list.")


def offset_start(offset: int, cursor: str | None) -> int:
    """Where a page starts, from either the ``offset`` a client already sends or a ``cursor``
    from ``next_cursor``. Both at once is refused: the two could disagree."""
    if cursor is None:
        return offset
    if offset:
        raise InvalidCursor("Give either cursor or offset, not both; they could disagree.")
    return decode_offset_cursor(cursor)


def normalize_limit(limit: int | None) -> int:
    """Clamp a requested page size into the allowed range."""
    if limit is None:
        return DEFAULT_LIMIT
    return max(1, min(limit, MAX_LIMIT))


def encode_keyset_cursor(after: str) -> str:
    """A cursor that resumes after a known sort key."""
    return _encode({"t": _KEYSET, "k": after})


def decode_keyset_cursor(cursor: str | None) -> str | None:
    """The sort key to resume after, or ``None`` for the first page."""
    if cursor is None:
        return None
    payload = _decode(cursor, expected=_KEYSET)
    value = payload.get("k")
    if not isinstance(value, str) or not value:
        raise InvalidCursor("This cursor carries no position; request the page without one.")
    return value


def encode_offset_cursor(offset: int) -> str:
    """A cursor that resumes at an index into a recomputed result."""
    return _encode({"t": _OFFSET, "o": offset})


def decode_offset_cursor(cursor: str | None) -> int:
    """The index to resume at, or ``0`` for the first page."""
    if cursor is None:
        return 0
    payload = _decode(cursor, expected=_OFFSET)
    value = payload.get("o")
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise InvalidCursor("This cursor carries no valid offset; request the page without one.")
    return value


def _encode(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode(cursor: str, *, expected: Literal["k", "o"]) -> dict[str, Any]:
    padding = "=" * (-len(cursor) % 4)
    try:
        raw = base64.urlsafe_b64decode(cursor + padding)
        payload = json.loads(raw)
    except (binascii.Error, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        raise InvalidCursor(
            "This is not a cursor this API issued. Cursors are opaque: pass back the "
            "next_cursor value from a previous response, unmodified."
        ) from exc
    if not isinstance(payload, dict) or payload.get("t") != expected:
        raise InvalidCursor(
            "This cursor was issued by a different endpoint. A cursor is only valid for the "
            "query that produced it; reusing one elsewhere would page through the wrong set."
        )
    return payload
