"""Typed links between papers, stored as arrays.

Three layers, each optional:

* **cites**   - paper A cites paper B (directed; the reverse list is kept too),
* **shared**  - A and B cite the same works; the value is how many,
* **similar** - B is among A's nearest neighbours in embedding space; the value is the cosine.

``works`` lists everything the collection cites often enough to matter, including papers outside the
collection, so reading paths can name a foundation paper without looking anything up online. All rows
are bundle row numbers. Older releases store JSON edge lists and a ``references`` column instead;
:meth:`PaperLinks.from_legacy` turns those into the same object.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any, Dict, Iterator, List, Mapping, Optional, Sequence, Tuple

import numpy as np
import pandas as pd

from .utils import ensure_dir

LINKS_DIR = "links"
WORKS_PARQUET = "works.parquet"
WORK_COLUMNS = ["work_id", "arxiv_id", "doi", "title", "year", "cited_by_count", "row", "n_citing"]
LAYERS = ("cites", "shared", "similar")


class Csr:
    """Rows of varying length: ``idx[indptr[i]:indptr[i+1]]`` with optional values."""

    def __init__(self, indptr: np.ndarray, idx: np.ndarray, val: Optional[np.ndarray] = None):
        self.indptr, self.idx, self.val = indptr, idx, val

    def __len__(self) -> int:
        return max(0, len(self.indptr) - 1)

    def row(self, i: int) -> np.ndarray:
        return np.asarray(self.idx[int(self.indptr[i]):int(self.indptr[i + 1])])

    def values(self, i: int) -> np.ndarray:
        s, e = int(self.indptr[i]), int(self.indptr[i + 1])
        return np.ones(e - s, dtype=np.float32) if self.val is None else np.asarray(self.val[s:e])

    @property
    def nnz(self) -> int:
        return int(self.indptr[-1]) if len(self.indptr) else 0

    def degree(self) -> np.ndarray:
        return np.diff(np.asarray(self.indptr))

    def take(self, rows: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
        """(position in ``rows``, target, value) for every link leaving ``rows``."""
        rows = np.asarray(rows, dtype=np.int64)
        starts = np.asarray(self.indptr)[rows]
        counts = np.asarray(self.indptr)[rows + 1] - starts
        total = int(counts.sum())
        if not total:
            return np.zeros(0, np.int64), np.zeros(0, np.int64), np.zeros(0, np.float32)
        src = np.repeat(np.arange(len(rows)), counts)
        at = np.arange(total) - np.repeat(np.cumsum(counts) - counts, counts) + np.repeat(starts, counts)
        val = np.ones(total, dtype=np.float32) if self.val is None else np.asarray(self.val[at], dtype=np.float32)
        return src, np.asarray(self.idx[at], dtype=np.int64), val

    def reverse(self, n: int) -> Csr:
        src = np.repeat(np.arange(len(self)), self.degree())
        return csr_from_pairs(np.asarray(self.idx, dtype=np.int64), src, n,
                              None if self.val is None else np.asarray(self.val))

    def save(self, directory: str, name: str) -> None:
        np.save(os.path.join(directory, f"{name}_indptr.npy"), np.asarray(self.indptr, dtype=np.int64))
        np.save(os.path.join(directory, f"{name}_idx.npy"), np.asarray(self.idx, dtype=np.int32))
        if self.val is not None:
            np.save(os.path.join(directory, f"{name}_val.npy"), np.asarray(self.val, dtype=np.float32))

    @classmethod
    def load(cls, directory: str, name: str) -> Optional[Csr]:
        p = os.path.join(directory, f"{name}_indptr.npy")
        if not os.path.exists(p):
            return None
        v = os.path.join(directory, f"{name}_val.npy")
        return cls(np.load(p), np.load(os.path.join(directory, f"{name}_idx.npy"), mmap_mode="r"),
                   np.load(v, mmap_mode="r") if os.path.exists(v) else None)


def csr_from_pairs(src: np.ndarray, dst: np.ndarray, n: int, val: Optional[np.ndarray] = None) -> Csr:
    """Group (src, dst) pairs by ``src``; order within a row follows the input order."""
    src = np.asarray(src, dtype=np.int64)
    order = np.argsort(src, kind="stable")
    indptr = np.zeros(n + 1, dtype=np.int64)
    np.cumsum(np.bincount(src, minlength=n), out=indptr[1:])
    return Csr(indptr, np.asarray(dst)[order].astype(np.int32), None if val is None else np.asarray(val)[order])


def _empty(n: int) -> Csr:
    return Csr(np.zeros(n + 1, dtype=np.int64), np.zeros(0, dtype=np.int32))


@dataclass
class PaperLinks:
    n: int
    cites: Csr
    cited_by: Csr
    shared: Csr
    similar: Csr
    refs: Csr                                   # paper -> row numbers of ``works``
    works: pd.DataFrame = field(default_factory=lambda: pd.DataFrame(columns=WORK_COLUMNS))

    @classmethod
    def empty(cls, n: int) -> PaperLinks:
        return cls(n, _empty(n), _empty(n), _empty(n), _empty(n), _empty(n))

    def counts(self) -> Dict[str, int]:
        return {"cites": self.cites.nnz, "shared": self.shared.nnz, "similar": self.similar.nnz}

    def has_references(self) -> bool:
        return self.refs.nnz > 0

    def among(self, rows: Sequence[int], layers: Sequence[str] = LAYERS,
              per_paper: Optional[int] = None) -> Dict[str, List[List[float]]]:
        """Links whose two ends are both in ``rows``, as ``[position, position, value]`` per layer.

        ``cites`` keeps its direction (first cites second); the other layers list each pair once.
        ``per_paper`` keeps only each paper's strongest links in the undirected layers."""
        members = np.asarray(rows, dtype=np.int64)
        pos = np.full(self.n, -1, dtype=np.int64)
        pos[members] = np.arange(len(members))
        out: Dict[str, List[List[float]]] = {}
        for layer in layers:
            src, dst, val = getattr(self, layer).take(members)
            d = pos[dst] if len(dst) else dst
            ok = (d >= 0) & (d != src)
            src, d, val = src[ok], d[ok], val[ok]
            if layer != "cites":
                if per_paper is not None and len(src):
                    order = np.lexsort((-val, src))
                    src, d, val = src[order], d[order], val[order]
                    first = np.r_[True, src[1:] != src[:-1]]
                    start = np.maximum.accumulate(np.where(first, np.arange(len(src)), 0))
                    top = np.arange(len(src)) - start < per_paper
                    src, d, val = src[top], d[top], val[top]
                a, b = np.minimum(src, d), np.maximum(src, d)
                if len(a):
                    _, keep = np.unique(a * len(members) + b, return_index=True)
                    a, b, val = a[keep], b[keep], val[keep]
                src, d = a, b
            out[layer] = [[int(x), int(y), round(float(v), 3)] for x, y, v in zip(src, d, val)]
        return out

    # -- persistence -----------------------------------------------------------
    def save(self, directory: str) -> None:
        out = ensure_dir(os.path.join(directory, LINKS_DIR))
        for name in ("cites", "cited_by", "shared", "similar", "refs"):
            getattr(self, name).save(out, name)
        self.works.to_parquet(os.path.join(out, WORKS_PARQUET), index=False)

    @classmethod
    def load(cls, directory: str, n: int) -> Optional[PaperLinks]:
        d = os.path.join(directory, LINKS_DIR)
        if not os.path.isdir(d):
            return None
        parts = {name: Csr.load(d, name) for name in ("cites", "cited_by", "shared", "similar", "refs")}
        if any(c is not None and len(c) != n for c in parts.values()):
            return None
        out = cls.empty(n)
        for name, c in parts.items():
            if c is not None:
                setattr(out, name, c)
        works = os.path.join(d, WORKS_PARQUET)
        if os.path.exists(works):
            out.works = pd.read_parquet(works)
        return out

    @classmethod
    def from_legacy(cls, df: pd.DataFrame, edges: Sequence, neighbors: Mapping[str, Sequence]) -> PaperLinks:
        n = len(df)
        out = cls.empty(n)
        if neighbors:
            src = [int(k) for k, v in neighbors.items() for _ in v]
            out.similar = csr_from_pairs(np.array(src), np.array([j for v in neighbors.values() for j, _ in v]), n,
                                         np.array([s for v in neighbors.values() for _, s in v], dtype=np.float32))
        pairs = [(e[0], e[1], e[3]) for e in edges if len(e) > 3]
        if pairs:
            arr = np.array(pairs, dtype=np.float64)
            a, b = arr[:, 0].astype(np.int64), arr[:, 1].astype(np.int64)
            out.shared = csr_from_pairs(np.r_[a, b], np.r_[b, a], n, np.r_[arr[:, 2], arr[:, 2]].astype(np.float32))
        if "references" in df.columns and "openalex_id" in df.columns:
            row = {str(o): i for i, o in enumerate(df["openalex_id"]) if o}
            src, dst = [], []
            for i, r in enumerate(df["references"]):
                for w in (r.split() if isinstance(r, str) else []):
                    j = row.get(w)
                    if j is not None and j != i:
                        src.append(i)
                        dst.append(j)
            if src:
                out.cites = csr_from_pairs(np.array(src), np.array(dst), n)
                out.cited_by = out.cites.reverse(n)
        return out


class NeighborView(Mapping):
    """``links.similar`` in the shape of the older ``neighbors.json`` ({str(i): [[j, sim], ...]})."""

    def __init__(self, similar: Csr):
        self._s = similar

    def __getitem__(self, key: Any) -> List[List[float]]:
        i = int(key)
        if not 0 <= i < len(self._s):
            raise KeyError(key)
        return [[int(j), round(float(v), 4)] for j, v in zip(self._s.row(i), self._s.values(i))]

    def __iter__(self) -> Iterator[str]:
        return (str(i) for i in range(len(self._s)))

    def __len__(self) -> int:
        return len(self._s)
