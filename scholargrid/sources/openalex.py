"""OpenAlex helpers shared by the offline enrichment steps."""
from __future__ import annotations

from typing import Dict, List, Optional

from . import RateLimiter

LIMITER = RateLimiter(0.1)


def abstract_from_index(inv: Optional[Dict[str, List[int]]]) -> str:
    if not inv:
        return ""
    pos = {}
    for word, idxs in inv.items():
        for i in idxs:
            pos[i] = word
    return " ".join(pos[i] for i in sorted(pos))
