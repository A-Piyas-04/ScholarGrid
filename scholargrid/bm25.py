"""Okapi BM25 lexical index over titles + abstracts.

Complements dense retrieval for exact-term queries (model names, acronyms,
dataset names). Stored in the bundle as a sparse term-frequency matrix plus
vocabulary, so the app needs no extra dependency.

The vocabulary also holds frequent two-word phrases ("technical debt"), and a
query's adjacent word pairs add a bonus, so papers using the words as a phrase
outrank papers that merely mention both words. Indexes built before bigrams
were added simply get no bonus.
"""
from __future__ import annotations

import os
import re
from collections import Counter
from typing import Dict, List, Optional, Sequence

import numpy as np
import scipy.sparse as sp

from .utils import ensure_dir, load_json, save_json

TOKEN_PATTERN = r"(?u)\b[\w][\w\-\.]*[\w]\b|\b\w\b"
_TOKEN_RE = re.compile(TOKEN_PATTERN)
_CHUNKED_BUILD_MIN = 100_000
_MMAP_PARTS = ("indptr", "indices", "data", "doc_len")


def tokenize(text: str) -> List[str]:
    from sklearn.feature_extraction.text import ENGLISH_STOP_WORDS

    return [t for t in _TOKEN_RE.findall(text.lower()) if t not in ENGLISH_STOP_WORDS]


class BM25Index:
    """``tf`` is kept as its three CSC arrays so they can be memory-mapped: a query then only
    reads the columns of its own terms."""

    def __init__(self, tf: sp.spmatrix, vocab: Dict[str, int], k1: float = 1.5, b: float = 0.75):
        csc = tf.tocsc()
        unigram = np.ones(csc.shape[1], dtype=bool)
        for term, j in vocab.items():
            if " " in term:
                unigram[j] = False
        doc_len = np.asarray(csc[:, unigram].sum(axis=1)).ravel().astype(np.float32)
        self._set(csc.indptr, csc.indices, csc.data, doc_len, vocab, k1, b)

    def _set(self, indptr: np.ndarray, indices: np.ndarray, data: np.ndarray, doc_len: np.ndarray,
             vocab: Dict[str, int], k1: float, b: float) -> None:
        self.indptr, self.indices, self.data, self.doc_len = indptr, indices, data, doc_len
        self.vocab, self.k1, self.b = vocab, k1, b
        self.n_docs = n_docs = len(doc_len)
        self.avgdl = float(doc_len.mean()) if n_docs else 1.0
        df = np.diff(indptr)
        self.idf = np.log(1.0 + (n_docs - df + 0.5) / (df + 0.5)).astype(np.float32)

    @property
    def tf(self) -> sp.csc_matrix:
        return sp.csc_matrix((np.asarray(self.data, dtype=np.float32), np.asarray(self.indices),
                              np.asarray(self.indptr)), shape=(self.n_docs, len(self.indptr) - 1))

    @classmethod
    def build(cls, texts: Sequence[str], max_features: Optional[int] = 200000) -> BM25Index:
        from sklearn.feature_extraction.text import CountVectorizer

        if len(texts) > _CHUNKED_BUILD_MIN:
            return cls._build_chunked(texts, int(max_features or 200000))
        vec = CountVectorizer(tokenizer=tokenize, lowercase=False, token_pattern=None,
                              ngram_range=(1, 2), max_features=max_features, dtype=np.float32)
        tf = vec.fit_transform(texts)
        vocab = {str(k): int(v) for k, v in vec.vocabulary_.items()}
        return cls(tf.tocsc(), vocab)

    @classmethod
    def _build_chunked(cls, texts: Sequence[str], max_features: int, chunk: int = 20000,
                       keep: int = 1_500_000) -> BM25Index:
        """The same index with bounded memory: count terms chunk by chunk (dropping the rarest when the
        table grows past ``keep``), then index with the chosen vocabulary."""
        from sklearn.feature_extraction.text import CountVectorizer

        totals: Counter = Counter()
        for s in range(0, len(texts), chunk):
            for t in texts[s:s + chunk]:
                toks = tokenize(t)
                totals.update(toks)
                totals.update(f"{a} {b}" for a, b in zip(toks, toks[1:]))
            floor = 1
            while len(totals) > keep:
                totals = Counter({k: v for k, v in totals.items() if v > floor})
                floor += 1
        vocab = {t: j for j, t in enumerate(sorted(t for t, _ in totals.most_common(max_features)))}
        del totals
        vec = CountVectorizer(tokenizer=tokenize, lowercase=False, token_pattern=None, ngram_range=(1, 2),
                              vocabulary=vocab, dtype=np.float32)
        parts = []
        for s in range(0, len(texts), chunk):
            tf = vec.transform(texts[s:s + chunk])
            tf.data = np.minimum(tf.data, 255).astype(np.uint8)
            tf.indices = tf.indices.astype(np.int32)
            parts.append(tf)
        return cls(sp.vstack(parts, format="csr").tocsc(), vocab)

    def query_terms(self, query: str) -> List[str]:
        return [t for t in dict.fromkeys(tokenize(query)) if t in self.vocab]

    def query_bigrams(self, query: str) -> List[str]:
        toks = tokenize(query)
        pairs = dict.fromkeys(f"{a} {b}" for a, b in zip(toks, toks[1:]))
        return [p for p in pairs if p in self.vocab]

    def scores(self, query: str, bigram_weight: float = 1.0) -> np.ndarray:
        out = np.zeros(self.n_docs, dtype=np.float32)
        norm = self.k1 * (1 - self.b + self.b * self.doc_len / max(self.avgdl, 1e-9))
        weighted = [(t, 1.0) for t in self.query_terms(query)]
        weighted += [(t, bigram_weight) for t in self.query_bigrams(query)]
        for term, weight in weighted:
            j = self.vocab[term]
            start, end = int(self.indptr[j]), int(self.indptr[j + 1])
            rows = np.asarray(self.indices[start:end])
            f = np.asarray(self.data[start:end], dtype=np.float32)
            out[rows] += weight * self.idf[j] * f * (self.k1 + 1) / (f + norm[rows])
        return out

    def topk(self, query: str, k: int) -> tuple[np.ndarray, np.ndarray]:
        s = self.scores(query)
        nz = np.flatnonzero(s)
        if len(nz) == 0:
            return np.array([], dtype=np.int64), np.array([], dtype=np.float32)
        k = min(k, len(nz))
        part = nz[np.argpartition(-s[nz], k - 1)[:k]]
        order = part[np.argsort(-s[part])]
        return order.astype(np.int64), s[order]

    # -- persistence -----------------------------------------------------------
    def save(self, directory: str) -> None:
        ensure_dir(directory)
        sp.save_npz(os.path.join(directory, "bm25_tf.npz"), self.tf.tocsr())
        save_json({"vocab": self.vocab, "k1": self.k1, "b": self.b},
                  os.path.join(directory, "bm25_meta.json"))

    @classmethod
    def load(cls, directory: str) -> Optional[BM25Index]:
        tf_path = os.path.join(directory, "bm25_tf.npz")
        meta_path = os.path.join(directory, "bm25_meta.json")
        if not (os.path.exists(tf_path) and os.path.exists(meta_path)):
            return None
        meta = load_json(meta_path)
        return cls(sp.load_npz(tf_path).tocsc(), meta["vocab"], meta["k1"], meta["b"])

    def save_mmap(self, directory: str) -> None:
        """Uncompressed arrays for serving (counts are capped at 255, which BM25 saturates long before)."""
        ensure_dir(directory)
        arrays = {"indptr": np.asarray(self.indptr, dtype=np.int64), "indices": np.asarray(self.indices, dtype=np.int32),
                  "data": np.minimum(np.asarray(self.data), 255).astype(np.uint8), "doc_len": self.doc_len}
        for name, arr in arrays.items():
            np.save(os.path.join(directory, f"bm25_{name}.npy"), arr)
        save_json({"vocab": self.vocab, "k1": self.k1, "b": self.b}, os.path.join(directory, "bm25_vocab.json"))

    @classmethod
    def load_mmap(cls, directory: str) -> Optional[BM25Index]:
        paths = [os.path.join(directory, f"bm25_{name}.npy") for name in _MMAP_PARTS]
        meta_path = os.path.join(directory, "bm25_vocab.json")
        if not all(os.path.exists(p) for p in [*paths, meta_path]):
            return None
        meta = load_json(meta_path)
        indptr, indices, data, doc_len = (np.load(p, mmap_mode="r") for p in paths)
        out = cls.__new__(cls)
        out._set(np.asarray(indptr), indices, data, np.asarray(doc_len), meta["vocab"], meta["k1"], meta["b"])
        return out


def reciprocal_rank_fusion(rankings: List[np.ndarray], k: int = 60) -> Dict[int, float]:
    fused: Dict[int, float] = {}
    for ranking in rankings:
        for rank, idx in enumerate(ranking, start=1):
            fused[int(idx)] = fused.get(int(idx), 0.0) + 1.0 / (k + rank)
    return fused
