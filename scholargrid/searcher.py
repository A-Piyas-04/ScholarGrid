"""The app's paper finder: everything comes from the release on disk, nothing from the network.

:class:`CollectionSearcher` wraps :func:`scholargrid.search.search` with paging, expansion and the
"more like this" and single-paper lookups the API and the topic builder need.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

import numpy as np

from .acronyms import Expander
from .search import SearchFilters, bundle_results, cluster_distribution, search
from .utils import similarities


class CollectionSearcher:
    def __init__(self, cfg: Any, bundle: Any):
        self.cfg = cfg
        self.bundle = bundle
        self._expander = Expander(bundle.acronyms, cfg["search"].get("synonyms"))

    def run(self, query: str, *, filters: Optional[SearchFilters] = None, sort: str = "relevance",
            citation_weight: float = 0.0, pages: int = 1, top_k: Optional[int] = None,
            mode: Optional[str] = None) -> Dict:
        scfg, b = self.cfg["search"], self.bundle
        pages = max(1, int(pages))
        res = search(query, b.embedder, b.embeddings, b.df, b.labels, b.clusters_meta, top_k=top_k, bm25=b.bm25,
                     index=b.index, cfg=self.cfg, filters=filters, sort=sort, citation_weight=citation_weight,
                     mode=mode, phrase_index=b.phrase, expansion=self._expander(query),
                     top_k_exact=int(scfg["top_k_exact"]) * pages, top_k_related=int(scfg["top_k_related"]) * pages)
        res["has_more"] = top_k is None and (res["n_exact_total"] > res["n_exact"] or bool(res["more_related"]))
        return res

    def similar(self, paper_id: str, top_k: int = 25) -> Dict:
        """Papers like ``paper_id``, by meaning."""
        b = self.bundle
        i = b.row_of(paper_id)
        rows: List[Dict] = []
        if i is not None and len(b.embeddings):
            sims = similarities(b.embeddings, b.embeddings[i])
            sims[i] = -np.inf
            k = min(int(top_k), len(sims) - 1)
            best = np.argpartition(-sims, k - 1)[:k] if k > 0 else np.zeros(0, dtype=np.int64)
            best = best[np.argsort(-sims[best])]
            rows = bundle_results(b.df, b.labels, b.clusters_meta, best.tolist(), sims[best].tolist())
            for rank, r in enumerate(rows, start=1):
                r["rank"] = rank
        title = paper_id if i is None else str(b.df.iloc[i]["title"])
        return {"query": f"papers like “{title}”", "title": title, "mode": "similar", "degraded": False,
                "results": rows, "result_indices": [r["bundle_index"] for r in rows], "n_exact": 0,
                "n_related": len(rows), "n_exact_total": 0, "has_more": False, "expansion": [],
                "cluster_distribution": cluster_distribution(rows, b.clusters_meta)}

    def paper(self, paper_id: str) -> Optional[Dict]:
        b = self.bundle
        i = b.row_of(paper_id)
        return None if i is None else bundle_results(b.df, b.labels, b.clusters_meta, [i], [None])[0]
