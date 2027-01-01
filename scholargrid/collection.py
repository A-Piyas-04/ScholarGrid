"""The offline paper collection: every arXiv paper with a computer-science primary category since a start date,
plus the older papers that collection cites most ("classics").

Nothing is sampled, because the app no longer asks outside services for papers: what is not in this file does not
exist for search, maps or novelty checks.

    python -m scholargrid.collection build                 # snapshot -> data/build/recent.parquet
    python -m scholargrid.collection topup                 # papers newer than the snapshot (arXiv OAI-PMH)
    python -m scholargrid.collection classics --min-cited 15   # after the citation download

The snapshot is read in parallel byte ranges, so memory stays small and the 5 GB file takes about a minute.
"""
from __future__ import annotations

import argparse
import json
import os
from concurrent.futures import ProcessPoolExecutor
from datetime import date
from typing import Dict, List, Optional, Sequence, Tuple

import pandas as pd

from .config import Config, load_config
from .data_ingest import COLUMNS, _parse_kaggle_date, clean_records
from .utils import ensure_dir, get_logger

log = get_logger("collection")

RECENT = "recent.parquet"
CLASSICS = "classics.parquet"
_RANGES = 48


def build_dir(cfg: Config) -> str:
    return ensure_dir(cfg.abspath("data/build"))


def _record(rec: Dict) -> Optional[Dict]:
    versions = rec.get("versions") or []
    first = (_parse_kaggle_date(versions[0].get("created")) if versions else None) or rec.get("update_date", "")
    if not first:
        return None
    last = _parse_kaggle_date(versions[-1].get("created")) if versions else None
    cats = rec.get("categories", "")
    return {"arxiv_id": f"{rec.get('id', '')}v{len(versions) or 1}", "title": rec.get("title", ""),
            "abstract": rec.get("abstract", ""),
            "authors": "; ".join(" ".join(p for p in (a[1], a[0]) if p).strip()
                                 for a in rec.get("authors_parsed", []) if a),
            "categories": cats, "primary_category": cats.split()[0] if cats else "", "first_submitted": first,
            "last_updated": last or rec.get("update_date") or first, "doi": rec.get("doi") or "",
            "journal_ref": rec.get("journal-ref") or "", "license": rec.get("license") or ""}


def _scan(args: Tuple[str, int, int, str, str, Optional[str]]) -> pd.DataFrame:
    """Matching papers whose line starts inside [lo, hi)."""
    path, lo, hi, start, end, ids_path = args
    wanted = set(pd.read_parquet(ids_path)["arxiv_id"].astype(str)) if ids_path else None
    rows: List[Dict] = []
    with open(path, "rb") as fh:
        if lo:
            fh.seek(lo - 1)
            fh.readline()
        while fh.tell() < hi:
            line = fh.readline()
            if not line:
                break
            if b"cs." not in line:
                continue
            rec = json.loads(line)
            if not rec.get("categories", "").startswith("cs."):
                continue
            if wanted is not None and str(rec.get("id")) not in wanted:
                continue
            row = _record(rec)
            if row and start <= row["first_submitted"][:10] <= end:
                rows.append(row)
    return pd.DataFrame(rows)


def read_snapshot(cfg: Config, path: str, start: str, end: str, *, ids_path: Optional[str] = None,
                  workers: int = 4) -> pd.DataFrame:
    size = os.path.getsize(path)
    jobs = [(path, size * i // _RANGES, size * (i + 1) // _RANGES, start, end, ids_path) for i in range(_RANGES)]
    with ProcessPoolExecutor(max_workers=workers) as pool:
        frames = [f for f in pool.map(_scan, jobs) if len(f)]
    if not frames:
        return pd.DataFrame(columns=COLUMNS)
    return clean(cfg, pd.concat(frames, ignore_index=True), start, end)


def clean(cfg: Config, df: pd.DataFrame, start: str, end: str) -> pd.DataFrame:
    """The app's own cleaning, over this collection's date window and every CS category."""
    d = cfg.raw["data"]
    saved = {k: d[k] for k in ("date_start", "date_end", "categories")}
    d.update(date_start=start, date_end=end, categories="all_cs")
    try:
        out = clean_records(df, cfg)
    finally:
        d.update(saved)
    return out[out["primary_category"].str.startswith("cs.")].reset_index(drop=True)


def merge(frames: Sequence[pd.DataFrame]) -> pd.DataFrame:
    """One row per arXiv id; later frames win."""
    df = pd.concat([f for f in frames if len(f)], ignore_index=True)
    df = df.drop_duplicates("arxiv_id", keep="last")
    return df.sort_values(["date", "arxiv_id"]).reset_index(drop=True)


def build_recent(cfg: Config, snapshot: str, start: str = "2023-01-01", workers: int = 4) -> pd.DataFrame:
    df = read_snapshot(cfg, snapshot, start, date.today().isoformat(), workers=workers)
    path = os.path.join(build_dir(cfg), RECENT)
    df.to_parquet(path, index=False, compression="zstd")
    log.info("Collection: %d papers, %s .. %s -> %s", len(df), df["date"].min().date(), df["date"].max().date(), path)
    return df


def topup(cfg: Config) -> pd.DataFrame:
    """Add papers newer than the snapshot through arXiv's official bulk interface (build time only)."""
    from .oai_pmh import harvest_range, month_chunks

    path = os.path.join(build_dir(cfg), RECENT)
    df = pd.read_parquet(path)
    start = (df["last_updated"].max() - pd.Timedelta(days=3)).date()
    o = cfg["data"]["oai_pmh"]
    for lo, hi in month_chunks(start, date.today()):
        rows = harvest_range(lo, hi, endpoint=o["endpoint"], set_spec=o["set"], metadata_prefix=o["metadata_prefix"],
                             sleep_seconds=float(o["sleep_seconds"]), max_retries=int(o["max_retries"]))
        log.info("arXiv bulk %s..%s: %d records", lo, hi, len(rows))
        if rows:
            new = clean(cfg, pd.DataFrame(rows), "2023-01-01", date.today().isoformat())
            df = merge([df, new])
            df.to_parquet(path, index=False, compression="zstd")
    log.info("Collection after top-up: %d papers, up to %s", len(df), df["date"].max().date())
    return df


def build_classics(cfg: Config, snapshot: str, min_cited: int, workers: int = 4) -> pd.DataFrame:
    """Older CS papers cited by at least ``min_cited`` papers of the collection."""
    from .citations import arxiv_citation_counts

    out = build_dir(cfg)
    recent = pd.read_parquet(os.path.join(out, RECENT), columns=["arxiv_id"])
    counts = arxiv_citation_counts(cfg)
    counts = counts[(counts >= min_cited) & ~counts.index.isin(set(recent["arxiv_id"].astype(str)))]
    ids_path = os.path.join(out, "classic_ids.parquet")
    pd.DataFrame({"arxiv_id": counts.index.astype(str), "cited_in_collection": counts.to_numpy()}).to_parquet(
        ids_path, index=False)
    df = read_snapshot(cfg, snapshot, "1990-01-01", "2022-12-31", ids_path=ids_path, workers=workers)
    df.to_parquet(os.path.join(out, CLASSICS), index=False, compression="zstd")
    log.info("Classics: %d older CS papers cited by at least %d papers of the collection.", len(df), min_cited)
    return df


def load_collection(cfg: Config) -> pd.DataFrame:
    out = build_dir(cfg)
    frames = [pd.read_parquet(os.path.join(out, f)) for f in (RECENT, CLASSICS)
              if os.path.exists(os.path.join(out, f))]
    return merge(frames)


def main(argv: Optional[List[str]] = None) -> None:
    p = argparse.ArgumentParser(description="Build the offline paper collection")
    p.add_argument("--config", default=None)
    p.add_argument("--snapshot", default="E:/Projects/Data/arxiv/arxiv-metadata-oai-snapshot.json")
    p.add_argument("--workers", type=int, default=4)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("build")
    sub.add_parser("topup")
    c = sub.add_parser("classics")
    c.add_argument("--min-cited", type=int, default=15)
    args = p.parse_args(argv)
    cfg = load_config(args.config)
    if args.cmd == "build":
        build_recent(cfg, args.snapshot, workers=args.workers)
    elif args.cmd == "topup":
        topup(cfg)
    else:
        build_classics(cfg, args.snapshot, args.min_cited, workers=args.workers)


if __name__ == "__main__":
    main()
