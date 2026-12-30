"""A bounded in-memory table of token buckets (anonymous gate and sign-in limit)."""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable
from typing import Final

__all__ = ["MAX_BUCKET_KEYS", "TokenBuckets"]

MAX_BUCKET_KEYS: Final = 10_000
#: Capacity divided by the refill rate: an untouched bucket is full again after this long.
_FULL_AFTER_SECONDS: Final = 60.0


class TokenBuckets:
    """A bounded table of token buckets: ``per_minute`` tokens, refilled continuously."""

    def __init__(
        self,
        per_minute: int,
        clock: Callable[[], float],
        max_keys: int = MAX_BUCKET_KEYS,
    ) -> None:
        self._capacity = float(per_minute)
        self._rate = per_minute / 60.0
        self._clock = clock
        self._max_keys = max_keys
        self._state: OrderedDict[str, tuple[float, float]] = OrderedDict()

    def take(self, key: str) -> float:
        """0.0 when a token was taken, else the seconds until one is available."""
        now = self._clock()
        # Expire old keys: a bucket untouched for one full refill (60 s) is full again, so dropping
        # it changes no answer. The table is in last-touched order, so the oldest are at the front.
        while self._state and now - next(iter(self._state.values()))[1] >= _FULL_AFTER_SECONDS:
            self._state.popitem(last=False)
        tokens, stamp = self._state.pop(key, (self._capacity, now))
        tokens = min(self._capacity, tokens + (now - stamp) * self._rate)
        wait = 0.0
        if tokens >= 1.0:
            tokens -= 1.0
        else:
            wait = (1.0 - tokens) / self._rate
        self._state[key] = (tokens, now)
        while len(self._state) > self._max_keys:  # bounded memory: evict the least recent
            self._state.popitem(last=False)
        return wait
