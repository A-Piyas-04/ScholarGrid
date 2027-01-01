"""Small HTTP helpers for the offline data-building steps (OpenAlex metadata, arXiv full text).

The app itself never uses these: papers are found in the local release only.
"""
from __future__ import annotations

import threading
import time
from typing import Any, Callable, Dict, Optional


class RateLimited(RuntimeError):
    """The source answered 429."""


class SourceUnavailable(RuntimeError):
    """The rate limiter could not admit the call in time."""


class RateLimiter:
    """At most one call per ``min_interval`` seconds, across threads."""

    def __init__(self, min_interval: float, clock: Callable[[], float] = time.monotonic):
        self.min_interval = float(min_interval)
        self._clock = clock
        self._next = 0.0
        self._lock = threading.Lock()

    def acquire(self, deadline: Optional[float] = None) -> None:
        with self._lock:
            now = self._clock()
            start = max(now, self._next)
            if deadline is not None and start > deadline:
                raise SourceUnavailable("rate limiter could not admit the call before the deadline")
            self._next = start + self.min_interval
        if start > now:
            time.sleep(start - now)


def http_get(url: str, params: Dict[str, Any], timeout: float, headers: Optional[Dict] = None):
    import requests

    resp = requests.get(url, params=params, timeout=max(0.5, timeout), headers=headers or {})
    if resp.status_code == 429:
        raise RateLimited(f"{url} returned 429")
    resp.raise_for_status()
    return resp
