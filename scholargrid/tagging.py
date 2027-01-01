"""Cheap labels for every paper, without an AI: known names and sentences that state an open problem.

The AI extraction reads full texts and covers a few thousand papers. To say "nobody here combined X with Y"
one needs to look at all of them, so this module searches each title and abstract for a list of task, method,
domain, dataset, modality and language names (``configs/tag_vocab.yaml`` plus the names the AI extraction found),
and picks out sentences such as "… remains largely unexplored".
"""
from __future__ import annotations

import os
import re
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from typing import Any, Collection, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

import numpy as np
import pandas as pd
import yaml

from .config import REPO_ROOT
from .links import Csr, csr_from_pairs
from .phrase import normalize
from .utils import ensure_dir, load_json, save_json

VOCAB_YAML = os.path.join(REPO_ROOT, "configs", "tag_vocab.yaml")
TAGS_DIR = "tags"
STATEMENTS_PARQUET = "open_statements.parquet"
FACETS = ("task", "method", "domain", "dataset", "modality", "language")
_MAX_WORDS = 6
# Extracted names that are everyday words say nothing about a paper.
_TOO_COMMON = {"classification", "regression", "optimization", "general", "other", "detection", "prediction", "c", "r",
               "generation", "segmentation", "training", "inference", "evaluation", "text", "method", "model", "go",
               "baseline", "random", "scratch", "average", "mean", "max", "base", "large", "small", "human", "code",
               "fine tuning", "supervised fine tuning", "model training", "neural network", "deep neural network",
               "deep learning", "machine learning", "natural language processing", "synthetic data", "synthetic"}

_CUES: Tuple[Tuple[str, str], ...] = (
    ("unexplored", r"(?:under|un)[- ]?(?:explored|studied|investigated|examined)|little[- ]explored|"
                   r"(?:largely|relatively|mostly) (?:ignored|neglected|overlooked)|rarely (?:studied|explored|considered)"),
    ("open", r"(?:remain|remains|remained|is|are|still) (?:an? )?(?:largely |still )?(?:open|unsolved|unresolved)|"
             r"open (?:problem|question|challenge|issue)s?|unanswered"),
    ("unknown", r"(?:little|not much) (?:is|was) known|(?:remain|remains) (?:unclear|unknown|poorly understood)|"
                r"poorly understood|not (?:yet )?(?:well|fully) understood"),
    ("lack", r"(?:lack|absence|scarcity|shortage) of (?:\w+[- ]){0,4}(?:benchmark|dataset|data|standard|evaluation|"
             r"framework|tool|method|research|stud|theor|understanding|guideline|consensus)\w*|"
             r"no (?:existing|prior|previous|systematic|comprehensive) (?:work|stud|benchmark|dataset|method)\w*|"
             r"(?:few|fewer) (?:studies|works|benchmarks|datasets) (?:have|has|exist|address|consider)"),
    ("limitation", r"(?:existing|current|prior|previous|most) (?:\w+[- ]){0,4}(?:fail|fails|struggle|struggles|"
                   r"cannot|do not|are limited|is limited|suffer|suffers|overlook|ignore|neglect)\w*"),
    ("future", r"future (?:work|research|studies|directions?) (?:should|could|must|need|needs|may|will|include|is needed)"),
)
CUE_NAMES = tuple(n for n, _ in _CUES)
_CUE_RES = [(n, re.compile(p, re.I)) for n, p in _CUES]
_ANY_CUE = re.compile("|".join(f"(?:{p})" for _, p in _CUES), re.I)
_SENTENCE = re.compile(r"(?<=[.!?])\s+(?=[A-Z\"“(])")


def common_words(texts: Iterable[str], share: float = 0.002) -> set:
    """Words written in lower case in at least ``share`` of the texts: "drop", "local", "credit". An extracted
    one-word name that is also such a word (the DROP dataset) would match mostly ordinary prose."""
    n = 0
    seen: Counter = Counter()
    for t in texts:
        n += 1
        seen.update({w for w in re.findall(r"[a-z]{3,}", str(t))})
    return {normalize(w) for w, c in seen.items() if c >= share * max(1, n)}


def load_vocab(extracted: Optional[Mapping[str, Mapping[str, Any]]] = None, min_papers: int = 2,
               path: str = VOCAB_YAML, common: Collection[str] = ()) -> List[Dict[str, Any]]:
    """``[{facet, value, aliases}]``: the curated list first, then extracted names it does not cover."""
    with open(path, encoding="utf-8") as fh:
        curated = yaml.safe_load(fh)
    out: List[Dict[str, Any]] = []
    taken: Dict[str, set] = {f: set() for f in FACETS}

    def add(facet: str, value: str, aliases: Iterable[str], hide: bool = False) -> None:
        forms = [a for a in dict.fromkeys([*([] if hide else [value]), *aliases]) if _usable(a)]
        keys = {normalize(a) for a in forms} - taken[facet]
        if normalize(value) in taken[facet] or not keys:
            return
        taken[facet] |= keys
        out.append({"facet": facet, "value": value, "aliases": [a for a in forms if normalize(a) in keys]})

    for facet in FACETS:
        for value, alt in (curated.get(facet) or {}).items():
            text = str(alt or "").strip()
            add(facet, str(value), [a.strip() for a in text.lstrip("!").split("|") if a.strip()], text.startswith("!"))
    curated_keys = set().union(*taken.values())
    for facet in ("task", "method", "dataset", "domain"):
        for value, info in ((extracted or {}).get(facet) or {}).items():
            if int((info or {}).get("n_papers") or (info or {}).get("count") or 0) < min_papers:
                continue
            names = [n for n in (str(value), *map(str, (info or {}).get("aliases", [])))
                     if normalize(n) not in curated_keys and normalize(n) not in common]
            if names and normalize(str(value)) not in curated_keys:
                add(facet, str(value), names, hide=str(value) not in names)
    return out


def _usable(name: str) -> bool:
    key = normalize(name)
    return bool(key) and key not in _TOO_COMMON and key.count(" ") < _MAX_WORDS and (len(key) > 2 or key in ("3d",))


def _index(vocab: Sequence[Mapping[str, Any]]) -> Dict[str, List[int]]:
    idx: Dict[str, List[int]] = {}
    for i, v in enumerate(vocab):
        for a in v["aliases"]:
            idx.setdefault(normalize(a), []).append(i)
    return idx


def find_names(text: str, index: Mapping[str, Sequence[int]], firsts: Mapping[str, int]) -> List[int]:
    """Vocabulary ids in ``text``; the longest name at a position wins, so "graph neural network" is not also
    counted as "neural network". ``firsts``: first word -> most words of any name starting with it."""
    words = normalize(text).split()
    found: Dict[int, None] = {}
    i, n = 0, len(words)
    while i < n:
        longest = firsts.get(words[i], 0)
        step = 1
        for k in range(min(longest, n - i), 0, -1):
            hit = index.get(" ".join(words[i:i + k]))
            if hit:
                for h in hit:
                    found[h] = None
                step = k
                break
        i += step
    return list(found)


def find_open_statements(abstract: str, max_chars: int = 420) -> List[Tuple[str, str]]:
    """``[(cue, sentence)]`` for the sentences of an abstract that say something is still open."""
    if not _ANY_CUE.search(abstract):
        return []
    out = []
    for s in _SENTENCE.split(abstract):
        s = s.strip()
        if not 40 <= len(s) <= max_chars:
            continue
        for name, rx in _CUE_RES:
            if rx.search(s):
                out.append((name, s))
                break
    return out


_W: Dict[str, Any] = {}


def _init(vocab: List[Dict[str, Any]]) -> None:
    index = _index(vocab)
    firsts: Dict[str, int] = {}
    for k in index:
        w = k.split()
        firsts[w[0]] = max(firsts.get(w[0], 0), len(w))
    _W.update(index=index, firsts=firsts)


def _work(job: Tuple[int, List[str], List[str]]) -> Tuple[List[int], List[int], List[int], List[Tuple[int, str, str]]]:
    start, titles, abstracts = job
    rows, vals, title_hit, states = [], [], [], []
    for off, (t, a) in enumerate(zip(titles, abstracts)):
        in_title = set(find_names(t, _W["index"], _W["firsts"]))
        for v in dict.fromkeys([*in_title, *find_names(a, _W["index"], _W["firsts"])]):
            rows.append(start + off)
            vals.append(v)
            title_hit.append(int(v in in_title))
        states += [(start + off, cue, s) for cue, s in find_open_statements(a)]
    return rows, vals, title_hit, states


@dataclass
class Tags:
    """Names per paper and papers per name. ``of.val`` is 1 when the name is in the title."""

    values: List[Dict[str, Any]]         # [{facet, value, n}]
    of: Csr                              # paper -> value ids
    papers: Csr                          # value id -> papers

    def save(self, directory: str) -> None:
        out = ensure_dir(os.path.join(directory, TAGS_DIR))
        self.of.save(out, "of")
        self.papers.save(out, "papers")
        save_json(self.values, os.path.join(out, "values.json"))

    @classmethod
    def load(cls, directory: str, n: int) -> Optional[Tags]:
        d = os.path.join(directory, TAGS_DIR)
        of, papers = Csr.load(d, "of"), Csr.load(d, "papers")
        if of is None or papers is None or len(of) != n:
            return None
        return cls(load_json(os.path.join(d, "values.json")), of, papers)

    def ids(self, facet: str) -> List[int]:
        return [i for i, v in enumerate(self.values) if v["facet"] == facet]

    def frame(self, rows: np.ndarray, arxiv_ids: Sequence[str]) -> pd.DataFrame:
        """The tags of ``rows`` in the shape of the AI-extracted ``paper_facets`` table."""
        src, val, in_title = self.of.take(rows)
        facet = np.array([v["facet"] for v in self.values] or [""], dtype=object)
        value = np.array([v["value"] for v in self.values] or [""], dtype=object)
        ids = np.asarray(arxiv_ids, dtype=object)
        v = value[val] if len(val) else np.zeros(0, dtype=object)
        return pd.DataFrame({"arxiv_id": ids[src], "facet": facet[val] if len(val) else v, "value_raw": v,
                             "role": np.where(in_title > 0, "title", "mentioned"), "value": v})


def tag_papers(df: pd.DataFrame, vocab: List[Dict[str, Any]], workers: int = 1, chunk: int = 5000
               ) -> Tuple[Tags, pd.DataFrame]:
    """(tags, open statements [row, arxiv_id, cue, sentence]) for every paper of ``df``."""
    jobs = ((s, df["title"].iloc[s:s + chunk].tolist(), df["abstract"].iloc[s:s + chunk].tolist())
            for s in range(0, len(df), chunk))
    if workers > 1:
        with ProcessPoolExecutor(workers, initializer=_init, initargs=(vocab,)) as pool:
            parts = list(pool.map(_work, jobs))
    else:
        _init(vocab)
        parts = [_work(j) for j in jobs]
    rows = np.array([r for p in parts for r in p[0]], dtype=np.int64)
    vals = np.array([v for p in parts for v in p[1]], dtype=np.int64)
    title = np.array([t for p in parts for t in p[2]], dtype=np.float32)
    counts = np.bincount(vals, minlength=len(vocab))
    values = [{"facet": v["facet"], "value": v["value"], "n": int(c)} for v, c in zip(vocab, counts)]
    tags = Tags(values, csr_from_pairs(rows, vals, len(df), title), csr_from_pairs(vals, rows, len(vocab)))
    states = pd.DataFrame([s for p in parts for s in p[3]], columns=["row", "cue", "sentence"])
    states.insert(1, "arxiv_id", df["arxiv_id"].to_numpy(dtype=object)[states["row"].to_numpy(dtype=np.int64)]
                  if len(states) else pd.Series(dtype=object))
    return tags, states
