"""The research map, loaded one level at a time so a collection of any size opens quickly.

* ``/map``            areas and how strongly they are linked,
* ``/map/area/{id}``  one area's papers,
* ``/map/topic/{key}`` the papers of a topic, grouped by sub-topic,
* ``/map/paper``      one paper: what it cites, what cites it, shared references, closest in meaning,
* ``/map/search``     matching papers anywhere in the collection.

Links always come by layer: ``cites`` (the first paper cites the second), ``shared`` (number of works both cite)
and ``similar`` (closeness in meaning, 0 to 1).
"""
from __future__ import annotations

from typing import Any, Dict, List, Sequence

import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Query

from ...search import search
from .. import serialize as ser
from ..deps import state
from ..schemas import MapOut, MapPaper, MapPaperOut, MapPapersOut
from ..state import AppState
from .topics import require_ws

router = APIRouter(tags=["map"])

_UNDIRECTED_PER_PAPER = 4          # keep each paper's strongest links; more only makes a hairball
_MIN_SHARED = 2                    # one common reference says little


def _short_authors(authors: str, n: int = 3) -> str:
    names = ser.split_authors(authors)
    return "; ".join(names[:n]) + (" et al." if len(names) > n else "")


def _papers(b: Any, rows: Sequence[int], groups: Sequence[int] | None = None) -> List[Dict[str, Any]]:
    sub = b.df.iloc[np.asarray(rows, dtype=int)]
    out = []
    for n, r in enumerate(sub.itertuples(index=False)):
        out.append({"id": str(r.arxiv_id), "t": str(r.title), "au": _short_authors(str(r.authors or "")),
                    "d": r.date.strftime("%Y-%m-%d"), "c": int(r.cluster_id), "x": round(float(r.x2d), 4),
                    "y": round(float(r.y2d), 4), "ci": int(r.cited_by_count),
                    "g": int(groups[n]) if groups is not None else -1})
    return out


def _links(b: Any, rows: Sequence[int]) -> Dict[str, List[List[float]]]:
    links = b.links.among(rows, per_paper=_UNDIRECTED_PER_PAPER)
    links["shared"] = [e for e in links["shared"] if e[2] >= _MIN_SHARED]
    return links


def _area_links(b: Any, layer: str, labels: np.ndarray, ids: np.ndarray) -> List[List[float]]:
    """Share of each area pair's possible links that exist, as ``[area, area, strength 0..1]`` (pairs listed once)."""
    csr = getattr(b.links, layer)
    if not csr.nnz or len(ids) < 2:
        return []
    at = np.full(int(max(ids.max(), labels.max())) + 2, -1)
    at[ids] = np.arange(len(ids))
    g = at[labels]                                       # label -1 reads the last cell, which stays -1
    a, c = np.repeat(g, csr.degree()), g[np.asarray(csr.idx)]
    ok = (a >= 0) & (c >= 0) & (a != c)
    k = len(ids)
    m = np.bincount(a[ok] * k + c[ok], minlength=k * k).reshape(k, k).astype(float)
    m = m + m.T
    size = np.maximum(np.bincount(g[g >= 0], minlength=k), 1).astype(float)
    m /= np.sqrt(np.outer(size, size))                   # otherwise the biggest areas look related to everything
    top = m.max() or 1.0
    keep = np.zeros_like(m, dtype=bool)
    best = np.argsort(-m, axis=1)[:, :6]
    keep[np.arange(k)[:, None], best] = True
    i, j = np.nonzero(np.triu((keep | keep.T) & (m > 0), 1))
    return [[int(ids[x]), int(ids[y]), round(float(m[x, y] / top), 4)] for x, y in zip(i, j)]


@router.get("/map", response_model=MapOut)
def map_areas(st: AppState = Depends(state)) -> Dict[str, Any]:
    b = st.require()
    key = ("map", b.path)
    if key not in st.map_cache:
        labels = b.df["cluster_id"].to_numpy().astype(int)
        inside = b.df[labels >= 0]
        mid = inside.groupby("cluster_id")[["x2d", "y2d"]].median()
        colors = ser.area_colors(b.clusters_meta, b)
        areas = []
        for c in sorted(b.clusters_meta.values(), key=lambda c: -int(c.get("size", 0))):
            cid = int(c["cluster_id"])
            if cid in mid.index:
                areas.append({"id": cid, "name": ser.area_name(b.clusters_meta, cid), "color": colors[cid],
                              "size": int(c.get("size", 0)), "field": str(c.get("field") or ""),
                              "x": round(float(mid.at[cid, "x2d"]), 4), "y": round(float(mid.at[cid, "y2d"]), 4)})
        ids = np.array([a["id"] for a in areas], dtype=int)
        st.map_cache[key] = {
            "version": str(b.meta.get("generated_at", "")), "areas": areas, "n_papers": len(b.df),
            "area_links": {n: _area_links(b, n, labels, ids) for n in ("cites", "shared", "similar")},
            "links": b.links.counts()}
    return st.map_cache[key]


@router.get("/map/area/{cid}", response_model=MapPapersOut)
def map_area(cid: int, include: str = Query("", max_length=4000, description="paper ids to add, comma separated"),
             st: AppState = Depends(state)) -> Dict[str, Any]:
    """The area's most-cited papers plus its newest ones, so recent work without citations is visible too."""
    b = st.require()
    rows = np.flatnonzero(b.df["cluster_id"].to_numpy() == cid)
    if cid < 0 or not len(rows):
        raise HTTPException(404, "This research area doesn't exist in the current collection.")
    cap = int(st.cfg["app"]["max_area_papers"])
    if len(rows) > cap:
        cites = b.df["cited_by_count"].to_numpy()[rows]
        dates = b.df["date"].to_numpy()[rows]
        cited = np.lexsort((-dates.astype("int64"), -cites))[: cap * 3 // 4]
        newest = np.argsort(-dates.astype("int64"), kind="stable")
        newest = newest[~np.isin(newest, cited)][: cap - len(cited)]
        shown = rows[np.concatenate([cited, newest])]
    else:
        shown = rows
    extra = [i for i in b.rows_of([p for p in include.split(",") if p][:100]) if b.df["cluster_id"].iat[i] == cid]
    ids: List[int] = np.union1d(shown, np.array(extra, dtype=int)).astype(int).tolist()
    return {"papers": _papers(b, ids), "links": _links(b, ids), "total": int(len(rows)), "groups": []}


@router.get("/map/topic/{key}", response_model=MapPapersOut)
def map_topic(key: str, st: AppState = Depends(state)) -> Dict[str, Any]:
    b = st.require()
    ws = require_ws(st, key)
    papers = [p for p in ws.papers if p.bundle_index is not None and p.bundle_index < len(b.df)]
    rows = [int(p.bundle_index) for p in papers]
    return {"papers": _papers(b, rows, [p.subtopic for p in papers]), "links": _links(b, rows), "total": len(rows),
            "groups": [{"id": s.id, "name": s.name, "size": s.size, "color": ser.ATLAS[n % len(ser.ATLAS)]}
                       for n, s in enumerate(ws.top_level())]}


@router.get("/map/paper", response_model=MapPaperOut)
def map_paper(id: str = Query(..., min_length=3, max_length=80), k: int = Query(12, ge=1, le=40),
              st: AppState = Depends(state)) -> Dict[str, Any]:
    """The paper, its related papers by relation (strongest or most cited first) and the links among them."""
    b = st.require()
    i = b.row_of(id)
    if i is None:
        raise HTTPException(404, "This paper isn't in the collection, so it has no place on the map.")
    links = b.links
    cites = b.df["cited_by_count"].to_numpy()

    def ranked(rows: np.ndarray, values: np.ndarray) -> List[List[float]]:
        ok = rows != i
        rows, values = rows[ok], values[ok]
        order = np.argsort(-values, kind="stable")[:k]
        return [[int(rows[o]), round(float(values[o]), 3)] for o in order]

    found = {"cites": ranked(links.cites.row(i), cites[links.cites.row(i)]),
             "cited_by": ranked(links.cited_by.row(i), cites[links.cited_by.row(i)]),
             "shared": [e for e in ranked(links.shared.row(i), links.shared.values(i)) if e[1] >= _MIN_SHARED],
             "similar": ranked(links.similar.row(i), links.similar.values(i))}
    if not found["similar"]:
        found["similar"] = [[int(r["bundle_index"]), round(float(r["sim"] or 0), 3)]
                            for r in st.searcher.similar(id, k)["results"]]
    rows = [i] + sorted({int(r) for rel in found.values() for r, _ in rel})
    pos = {r: n for n, r in enumerate(rows)}
    outside: List[Dict[str, Any]] = []
    refs = links.refs.row(i) if links.has_references() else np.zeros(0, dtype=int)
    if len(refs):
        w = links.works.iloc[refs]
        w = w[(w["row"] < 0) & w["title"].astype(bool)].sort_values("n_citing", ascending=False).head(k)
        outside = [{"title": str(r.title), "year": int(r.year) if r.year and r.year > 0 else None,
                    "cited_by_count": int(r.cited_by_count or 0), "n_citing": int(r.n_citing),
                    "url": (f"https://arxiv.org/abs/{r.arxiv_id}" if r.arxiv_id else
                            f"https://doi.org/{r.doi}" if r.doi else "")} for r in w.itertuples()]
    return {"papers": _papers(b, rows),
            "relations": {n: [[pos[int(r)], v] for r, v in rel] for n, rel in found.items()},
            "totals": {"cites": int(links.cites.degree()[i]), "cited_by": int(links.cited_by.degree()[i])},
            "links": _links(b, rows), "outside": outside}


@router.get("/map/search", response_model=List[MapPaper])
def map_search(q: str = Query(..., min_length=1, max_length=300), k: int = Query(60, ge=1, le=200),
               st: AppState = Depends(state)) -> List[Dict[str, Any]]:
    """Matching papers, best first."""
    b = st.require()
    res = search(q, b.embedder, b.embeddings, b.df, b.labels, b.clusters_meta, top_k=k, bm25=b.bm25, index=b.index,
                 cfg=st.cfg, phrase_index=b.phrase, acronyms=b.acronyms)
    return _papers(b, [int(i) for i in res["result_indices"]])
