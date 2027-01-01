"""Retrieve the papers of one topic from the local collection, with their vectors."""
from __future__ import annotations

from typing import Any, Dict, List, Tuple

import numpy as np

from ..config import Config
from ..utils import l2_normalize
from .model import WsPaper

_MAX_ABSTRACT = 1200


def _paper(r: Dict) -> WsPaper:
    return WsPaper(paper_id=str(r["paper_id"]), title=str(r.get("title") or ""),
                   abstract=str(r.get("abstract") or "")[:_MAX_ABSTRACT], date=str(r.get("date") or "")[:10],
                   cited_by_count=int(r.get("cited_by_count") or 0), url=str(r.get("url") or ""),
                   bundle_index=int(r["bundle_index"]), is_new=False,
                   sim=None if r.get("sim") is None else round(float(r["sim"]), 4))


def retrieve(query: str, bundle: Any, searcher: Any, cfg: Config) -> Tuple[List[WsPaper], np.ndarray, List[str]]:
    """Returns (papers, vectors aligned with them, warnings)."""
    w = cfg["workspace"]
    if searcher is None:
        from ..searcher import CollectionSearcher

        searcher = CollectionSearcher(cfg, bundle)
    papers = [_paper(r) for r in searcher.run(query, top_k=int(w["max_papers"]))["results"]]
    warnings = ([] if len(papers) >= int(w["min_papers"])
                else ["Few papers in the collection match this topic; try a broader phrase."])
    dim = int(bundle.embeddings.shape[1]) if len(bundle.embeddings) else 1
    if not papers:
        return papers, np.zeros((0, dim), dtype=np.float32), warnings
    idx = np.array([p.bundle_index for p in papers], dtype=int)
    return papers, l2_normalize(np.asarray(bundle.embeddings[idx], dtype=np.float32)), warnings
