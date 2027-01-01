"""Research areas and fields for large collections, from the nearest-neighbour graph.

Density clustering left 43% of the papers of the 48,000-paper release without an area. Here papers are nodes,
each linked to its most similar papers, and the Leiden algorithm finds groups with many links inside and few
outside. Nearly every paper gets an area; only papers whose neighbours are scattered over many areas stay
unassigned. The areas themselves are then grouped the same way into a few dozen broad fields, which gives the
field -> area -> paper levels of the map.
"""
from __future__ import annotations

from typing import Any, Dict, Tuple

import numpy as np

from .utils import get_logger

log = get_logger("communities")


def knn(vectors: np.ndarray, k: int, chunk: int = 4096) -> Tuple[np.ndarray, np.ndarray]:
    """Exact nearest neighbours (idx int32, cosine float32), without the paper itself."""
    import faiss  # type: ignore

    x = np.ascontiguousarray(vectors, dtype=np.float32)
    index = faiss.IndexFlatIP(x.shape[1])
    index.add(x)
    idx = np.empty((len(x), k), dtype=np.int32)
    sim = np.empty((len(x), k), dtype=np.float32)
    for s in range(0, len(x), chunk):
        d, i = index.search(x[s:s + chunk], k + 1)
        me = i == np.arange(s, s + len(i))[:, None]
        me[~me.any(axis=1), -1] = True            # duplicates can push the paper itself out of its own list
        idx[s:s + chunk] = i[~me].reshape(len(i), k)
        sim[s:s + chunk] = d[~me].reshape(len(i), k)
        if s and (s // chunk) % 10 == 0:
            log.info("Neighbours: %d / %d papers.", s, len(x))
    return idx, sim


def _graph(idx: np.ndarray, sim: np.ndarray) -> Any:
    import igraph as ig  # type: ignore

    n, k = idx.shape
    a = np.repeat(np.arange(n), k)
    b = idx.ravel().astype(np.int64)
    lo, hi = np.minimum(a, b), np.maximum(a, b)
    key, first = np.unique(lo * n + hi, return_index=True)
    w = np.clip(sim.ravel()[first], 0.0, 1.0).astype(np.float64) ** 2
    g = ig.Graph(n=n, edges=np.stack([key // n, key % n], axis=1).tolist(), directed=False)
    g.es["weight"] = w.tolist()
    return g


def _leiden(g: Any, resolution: float, seed: int, iterations: int = 2) -> np.ndarray:
    import random

    import igraph as ig  # type: ignore

    random.seed(seed)
    ig.set_random_number_generator(random)
    part = g.community_leiden(objective_function="modularity", weights="weight", resolution=resolution,
                              n_iterations=iterations)
    return np.asarray(part.membership, dtype=np.int64)


def _count(labels: np.ndarray, min_size: int) -> int:
    return int((np.bincount(labels) >= min_size).sum())


def _find_resolution(g: Any, target: int, min_size: int, seed: int, steps: int = 7) -> float:
    """A resolution giving about ``target`` groups of at least ``min_size`` (more resolution = more groups)."""
    lo, hi = 0.05, 200.0
    best, gap = 1.0, None
    for _ in range(steps):
        mid = float(np.sqrt(lo * hi))
        n = _count(_leiden(g, mid, seed, 1), min_size)
        log.info("Resolution %.2f -> %d groups of at least %d.", mid, n, min_size)
        if gap is None or abs(n - target) < gap:
            best, gap = mid, abs(n - target)
        if gap <= 0.08 * target:
            break
        lo, hi = (mid, hi) if n < target else (lo, mid)
    return best


def _votes(labels: np.ndarray, idx: np.ndarray, sim: np.ndarray, n_groups: int) -> Any:
    """Per paper, how strongly its neighbours point to each group (rows sum to 1)."""
    import scipy.sparse as sp

    n, k = idx.shape
    nb = labels[idx]
    ok = nb >= 0
    rows = np.repeat(np.arange(n), k)[ok.ravel()]
    m = sp.csr_matrix((np.clip(sim, 0, 1).ravel()[ok.ravel()] ** 2, (rows, nb.ravel()[ok.ravel()])), shape=(n, n_groups))
    total = np.asarray(m.sum(axis=1)).ravel()
    return (sp.diags(1.0 / np.where(total == 0, 1.0, total)) @ m).tocsr()


def find_areas(idx: np.ndarray, sim: np.ndarray, *, target: int = 250, min_size: int = 200, fields: int = 28,
               min_support: float = 0.3, seed: int = 42) -> Tuple[np.ndarray, Dict[int, int], Dict[str, Any]]:
    """(area per paper or -1, area -> field, stats). Areas are numbered by size, largest first."""
    g = _graph(idx, sim)
    res = _find_resolution(g, target, min_size, seed)
    raw = _leiden(g, res, seed, 4)
    sizes = np.bincount(raw)
    keep = np.flatnonzero(sizes >= min_size)
    order = keep[np.argsort(-sizes[keep])]
    renum = np.full(len(sizes), -1, dtype=np.int64)
    renum[order] = np.arange(len(order))
    labels = renum[raw]
    # Papers of groups too small to be an area, and papers between areas, go where their neighbours are.
    for _ in range(3):
        v = _votes(labels, idx, sim, len(order))
        best = np.asarray(v.argmax(axis=1)).ravel()
        support = np.asarray(v.max(axis=1).todense()).ravel()
        own = np.asarray(v[np.arange(len(labels)), np.maximum(labels, 0)]).ravel()
        move = ((labels < 0) | (own < min_support)) & (support >= min_support)
        labels = np.where(move, best, labels)
    v = _votes(labels, idx, sim, len(order))
    own = np.asarray(v[np.arange(len(labels)), np.maximum(labels, 0)]).ravel()
    labels[(labels >= 0) & (own < min_support / 2)] = -1
    field_of = _group_fields(labels, idx, sim, len(order), fields, seed)
    again = _leiden(g, res, seed + 1, 4)
    from sklearn.metrics import adjusted_rand_score

    stats = {"resolution": round(res, 3), "areas": len(order), "fields": len(set(field_of.values())),
             "unassigned": round(float((labels < 0).mean()), 4),
             "agreement_other_seed": round(float(adjusted_rand_score(raw, again)), 4)}
    log.info("Areas: %s", stats)
    return labels, field_of, stats


def _group_fields(labels: np.ndarray, idx: np.ndarray, sim: np.ndarray, n_areas: int, target: int, seed: int
                  ) -> Dict[int, int]:
    import igraph as ig  # type: ignore

    if n_areas <= target:
        return {a: a for a in range(n_areas)}
    a = np.repeat(labels, idx.shape[1])
    b = labels[idx].ravel()
    ok = (a >= 0) & (b >= 0) & (a != b)
    m = np.zeros((n_areas, n_areas))
    np.add.at(m, (a[ok], b[ok]), np.clip(sim.ravel()[ok], 0, 1) ** 2)
    m += m.T
    i, j = np.nonzero(np.triu(m))
    g = ig.Graph(n=n_areas, edges=np.stack([i, j], axis=1).tolist())
    g.es["weight"] = m[i, j].tolist()
    member = _leiden(g, _find_resolution(g, target, 1, seed, steps=12), seed, 10)
    size = np.bincount(labels[labels >= 0], minlength=n_areas)
    total = np.bincount(member, weights=size)
    rank = np.empty(len(total), dtype=np.int64)
    rank[np.argsort(-total)] = np.arange(len(total))
    return {k: int(rank[f]) for k, f in enumerate(member)}
