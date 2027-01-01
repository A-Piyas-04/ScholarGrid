"""Open problems (Gap Cards) for a topic workspace, novelty re-checks, and offline area cards."""
from __future__ import annotations

from collections import Counter
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from ...gaps.model import TYPE_HELP, TYPE_LABELS
from ...gaps.workspace import gaps_for_workspace, load_cached_gaps, recheck_novelty
from .. import serialize as ser
from ..deps import state, track
from ..schemas import GapBrowseOut, GapListItem, GapsOut, JobOut, JobStarted, RecheckIn
from ..state import AppState
from .topics import require_ws

router = APIRouter(tags=["open problems"])


@router.get("/gaps/types")
def gap_types() -> Dict[str, Dict[str, str]]:
    return {k: {"label": v, "help": TYPE_HELP.get(k, "")} for k, v in TYPE_LABELS.items()}


def _ready_made(st: AppState) -> List[Dict[str, Any]]:
    """Every gap card that came with the collection, with its area, best first."""
    b = st.require()
    key = ("gaps", b.path)
    if key not in st.map_cache:
        rows: List[Dict[str, Any]] = []
        for cid, cards in ((b.gaps or {}).get("areas") or {}).items():
            info = ser.area_info(b.clusters_meta, cid)
            for c in cards:
                rows.append({"card": c, "area_id": int(cid), "area_name": ser.area_name(b.clusters_meta, int(cid)),
                             "field": str(info.get("field") or "")})
        for c in (b.gaps or {}).get("global") or []:          # missing links between two areas
            names = [n for n in (c.get("key_terms") or {}).values() if n]
            rows.append({"card": c, "area_id": None, "area_name": " and ".join(names[:2]), "field": ""})
        rows.sort(key=lambda r: -float((r["card"].get("scores") or {}).get("total") or 0))
        st.map_cache[key] = rows
    return st.map_cache[key]


@router.get("/gaps", response_model=GapBrowseOut)
def browse_gaps(field: str = Query("", max_length=120), area: Optional[int] = None, type: str = Query("", max_length=40),
                novelty: Literal["", "novel", "partially_explored", "not_checked"] = "",
                confidence: Literal["", "high", "medium"] = "", beginner: bool = False, q: str = Query("", max_length=200),
                offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=50), st: AppState = Depends(state)) -> Dict:
    """Ready-made open problems for the whole collection, filtered. ``confidence=medium`` means medium or high."""
    rows = _ready_made(st)
    fields = Counter(r["field"] for r in rows if r["field"])
    areas = Counter((r["area_id"], r["area_name"], r["field"]) for r in rows if r["area_id"] is not None)
    words = q.lower().split()

    def keep(r: Dict[str, Any]) -> bool:
        c = r["card"]
        text = f"{c['title']} {c['statement']} {r['area_name']}".lower() if words else ""
        return ((not field or r["field"] == field) and (area is None or r["area_id"] == area)
                and (not type or c["type"] == type)
                and (not novelty or (c.get("novelty") or {}).get("status", "not_checked") == novelty)
                and (not confidence or c.get("confidence") in (("high",) if confidence == "high" else ("high", "medium")))
                and (not beginner or bool(c.get("beginner_friendly"))) and all(w in text for w in words))

    hits = [r for r in rows if keep(r)]
    return {"total": len(hits), "total_all": len(rows), "items": hits[offset: offset + limit],
            "fields": [{"name": f, "n": n} for f, n in sorted(fields.items())],
            "areas": [{"id": i, "name": name, "field": f, "n": n}
                      for (i, name, f), n in sorted(areas.items(), key=lambda t: t[0][1])],
            "types": dict(Counter(r["card"]["type"] for r in rows))}


@router.get("/gaps/card/{gap_id}", response_model=GapListItem)
def gap_card(gap_id: str, st: AppState = Depends(state)) -> Dict:
    hit = next((r for r in _ready_made(st) if r["card"]["id"] == gap_id), None)
    if hit is None:
        raise HTTPException(404, "This open problem is not in the current collection any more.")
    return hit


@router.post("/topics/{key}/gaps", response_model=JobStarted)
def start_gaps(key: str, request: Request, refresh: bool = False, st: AppState = Depends(state)) -> Dict:
    st.require()
    if not st.cfg["gaps"]["enabled"]:
        raise HTTPException(503, "Open-problem detection is turned off in the configuration.")
    ws = require_ws(st, key)
    if not refresh and load_cached_gaps(key, st.cfg) is not None:
        return {"ready": True, "key": key}

    def run(progress):
        data = gaps_for_workspace(ws, st.bundle, st.cfg, st.llm(), progress=progress,
                                  use_cache=not refresh)
        return {"key": key, "n_cards": len(data.get("cards") or []),
                "quota_stopped": bool((data.get("stats") or {}).get("quota_stopped"))}

    track(st, request, "gaps_started", refresh=refresh)
    job = st.jobs.submit("gaps", run, dedupe_key=f"gaps:{key}:{refresh}", meta={"key": key, "query": ws.query})
    return {"ready": False, "key": key, "job": job.public()}


@router.get("/topics/{key}/gaps", response_model=GapsOut)
def get_gaps(key: str, st: AppState = Depends(state)) -> Dict:
    data = load_cached_gaps(key, st.cfg)
    if data is None:
        raise HTTPException(404, "Open problems have not been generated for this topic yet.")
    return data


@router.post("/gaps/recheck", response_model=JobOut)
def recheck(body: RecheckIn, st: AppState = Depends(state)) -> Dict:
    st.require()
    ws = require_ws(st, body.ws_key)

    def run(progress):
        progress("Searching recent papers that might already solve this…", 0.2)
        return recheck_novelty(body.card, ws, st.bundle, st.cfg, st.llm())

    return st.jobs.submit("novelty", run, dedupe_key=f"novelty:{body.ws_key}:{body.card.get('id')}").public()
