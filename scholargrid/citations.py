"""Citation data for the collection, downloaded once at build time from Semantic Scholar's public batch endpoint.

OpenAlex lists references for only about 28% of arXiv preprints; Semantic Scholar has them for about 96%. Each
request covers up to ``BATCH`` papers and is stored as one Parquet pair under ``data/raw/s2/`` (papers + references),
so the download can be stopped and resumed at any time:

    python -m scholargrid.citations fetch        # resumable, several hours without an API key
    python -m scholargrid.citations status

An ``S2_API_KEY`` in the environment is used when present. The app itself never calls this module's network code.
"""
from __future__ import annotations

import argparse
import glob
import hashlib
import os
import random
import time
from typing import Any, Dict, Iterator, List, Optional, Sequence, Tuple

import pandas as pd

from .config import Config, load_config
from .utils import ensure_dir, get_logger

log = get_logger("citations")

API = "https://api.semanticscholar.org/graph/v1/paper/batch"
FIELDS = ("externalIds,citationCount,influentialCitationCount,venue,references.paperId,references.externalIds,"
          "references.title,references.year,references.citationCount")
BATCH = 250
PAPER_COLUMNS = ["arxiv_id", "s2_id", "citations", "influential", "venue", "n_refs"]
REF_COLUMNS = ["arxiv_id", "ref_s2", "ref_arxiv", "ref_doi", "title", "year", "citations"]


def store_dir(cfg: Config) -> str:
    return ensure_dir(os.path.join(cfg.raw_dir, "s2"))


def parse_batch(ids: Sequence[str], items: Sequence[Optional[Dict]]) -> Tuple[pd.DataFrame, pd.DataFrame]:
    """(papers, references). Papers Semantic Scholar does not know get a row with an empty ``s2_id``."""
    papers: List[Dict] = []
    refs: List[Dict] = []
    for aid, it in zip(ids, items):
        if not it:
            papers.append({"arxiv_id": aid, "s2_id": "", "citations": 0, "influential": 0, "venue": "", "n_refs": 0})
            continue
        rs = [r for r in (it.get("references") or []) if r and (r.get("paperId") or r.get("externalIds"))]
        papers.append({"arxiv_id": aid, "s2_id": it.get("paperId") or "", "citations": int(it.get("citationCount") or 0),
                       "influential": int(it.get("influentialCitationCount") or 0), "venue": it.get("venue") or "",
                       "n_refs": len(rs)})
        for r in rs:
            ext = r.get("externalIds") or {}
            refs.append({"arxiv_id": aid, "ref_s2": r.get("paperId") or "", "ref_arxiv": str(ext.get("ArXiv") or ""),
                         "ref_doi": str(ext.get("DOI") or ""), "title": r.get("title") or "",
                         "year": int(r.get("year") or 0), "citations": int(r.get("citationCount") or 0)})
    return pd.DataFrame(papers, columns=PAPER_COLUMNS), pd.DataFrame(refs, columns=REF_COLUMNS)


class TooLarge(RuntimeError):
    pass


def _request(session: Any, ids: Sequence[str], key: str, max_wait_s: float = 900.0) -> List[Optional[Dict]]:
    """One batch, waiting out throttling (HTTP 429) with growing, jittered pauses."""
    wait, waited = 3.0, 0.0
    headers = {"x-api-key": key} if key else {}
    while True:
        try:
            r = session.post(API, params={"fields": FIELDS}, json={"ids": [f"ARXIV:{a}" for a in ids]},
                             headers=headers, timeout=120)
            code = r.status_code
            if code == 200:
                return r.json()
            if code == 400 and len(ids) > 1:
                raise TooLarge(r.text[:200])
            if code == 400:                      # a single id it cannot parse
                return [None]
        except (OSError, ValueError) as exc:     # network errors and truncated bodies
            code = type(exc).__name__
        if waited >= max_wait_s:
            raise RuntimeError(f"Semantic Scholar keeps refusing requests ({code}); run again later to resume.")
        pause = wait * random.uniform(0.8, 1.3)
        time.sleep(pause)
        waited += pause
        wait = min(60.0, wait * 1.5)


def done_ids(cfg: Config) -> set:
    out: set = set()
    for p in glob.glob(os.path.join(store_dir(cfg), "papers-*.parquet")):
        out.update(pd.read_parquet(p, columns=["arxiv_id"])["arxiv_id"].astype(str))
    return out


def _save(cfg: Config, ids: Sequence[str], papers: pd.DataFrame, refs: pd.DataFrame) -> None:
    tag = hashlib.sha1(",".join(ids).encode()).hexdigest()[:16]
    d = store_dir(cfg)
    # References first: a papers file marks the batch as complete.
    for name, df in ((f"refs-{tag}.parquet", refs), (f"papers-{tag}.parquet", papers)):
        tmp = os.path.join(d, name + ".tmp")
        df.to_parquet(tmp, index=False, compression="zstd")
        os.replace(tmp, os.path.join(d, name))


def fetch(cfg: Config, ids: Sequence[str], *, session: Any = None, batch: int = BATCH,
          pause_s: float = 1.1, limit: Optional[int] = None) -> int:
    """Download every paper in ``ids`` not stored yet. Returns the number of papers fetched in this call."""
    import requests

    session = session or requests.Session()
    key = os.environ.get("S2_API_KEY", "")
    have = done_ids(cfg)
    todo = [a for a in dict.fromkeys(map(str, ids)) if a not in have]
    random.Random(7).shuffle(todo)               # a partial download is then an unbiased sample
    todo = todo[:limit] if limit else todo
    log.info("Citations: %d papers stored, %d to fetch.", len(have), len(todo))
    t0, n, i = time.time(), 0, 0
    size = batch
    while i < len(todo):
        chunk = todo[i:i + size]
        try:
            items = _request(session, chunk, key)
        except TooLarge:
            size = max(1, size // 2)
            log.info("Response too large; using %d papers per request.", size)
            continue
        papers, refs = parse_batch(chunk, items)
        _save(cfg, chunk, papers, refs)
        i += len(chunk)
        n += len(chunk)
        if (n // size) % 10 == 0:
            rate = n / max(1e-9, time.time() - t0)
            log.info("Citations: %d / %d papers (%.1f/s, about %.1f h left).", n, len(todo), rate,
                     (len(todo) - n) / rate / 3600)
        time.sleep(pause_s)
    return n


def iter_refs(cfg: Config, columns: Optional[List[str]] = None) -> Iterator[pd.DataFrame]:
    for p in sorted(glob.glob(os.path.join(store_dir(cfg), "refs-*.parquet"))):
        yield pd.read_parquet(p, columns=columns)


def load_papers(cfg: Config) -> pd.DataFrame:
    parts = [pd.read_parquet(p) for p in sorted(glob.glob(os.path.join(store_dir(cfg), "papers-*.parquet")))]
    if not parts:
        return pd.DataFrame(columns=PAPER_COLUMNS)
    return pd.concat(parts, ignore_index=True).drop_duplicates("arxiv_id", keep="last").reset_index(drop=True)


def arxiv_citation_counts(cfg: Config) -> pd.Series:
    """How many collection papers cite each arXiv paper."""
    total: Optional[pd.Series] = None
    for df in iter_refs(cfg, ["arxiv_id", "ref_arxiv"]):
        df = df[df["ref_arxiv"] != ""].drop_duplicates()
        c = df["ref_arxiv"].value_counts()
        total = c if total is None else total.add(c, fill_value=0)
    return (total if total is not None else pd.Series(dtype=float)).astype(int).sort_values(ascending=False)


def main(argv: Optional[List[str]] = None) -> None:
    from .collection import load_collection

    p = argparse.ArgumentParser(description="Download citation data for the collection (build time only)")
    p.add_argument("--config", default=None)
    p.add_argument("cmd", choices=["fetch", "status"])
    p.add_argument("--limit", type=int, default=None)
    p.add_argument("--batch", type=int, default=BATCH)
    args = p.parse_args(argv)
    cfg = load_config(args.config)
    ids = load_collection(cfg)["arxiv_id"].astype(str).tolist()
    if args.cmd == "fetch":
        print("fetched", fetch(cfg, ids, limit=args.limit, batch=args.batch))
    papers = load_papers(cfg)
    known = papers[papers["s2_id"] != ""]
    print(f"{len(papers)} of {len(ids)} papers stored; {len(known)} known to Semantic Scholar, "
          f"{int((known['n_refs'] > 0).sum())} with references")


if __name__ == "__main__":
    main()
