"""Put a release together from the GitHub build results and this computer's citation data.

    python -m scholargrid.assemble --results data/build/gh-full --out data/build/release

``--results`` holds what ``gh run download`` saved: ``analysis/`` and ``embed-0/`` ... ``embed-N/``. Citation data stays
on this computer, which is why this step does too. Reference files are read one at a time and kept as numbers, so 15
million references need a few hundred MB. Research gaps are not made here.
"""
from __future__ import annotations

import argparse
import glob
import hashlib
import os
import re
import shutil
from datetime import UTC, datetime
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
import pandas as pd

from .citations import iter_refs
from .citations import load_papers as load_s2_papers
from .config import Config, load_config
from .links import WORK_COLUMNS, PaperLinks, csr_from_pairs
from .release_import import write_checksums
from .serving import build
from .tagging import STATEMENTS_PARQUET, TAGS_DIR
from .utils import ensure_dir, get_logger, load_json, save_json

log = get_logger("assemble")

MIN_CITING = 3            # an outside work is stored once this many collection papers cite it
SHARED_TOP = 15           # strongest shared-reference links kept per paper
SHARED_MIN = 2
HUB = 3000                # works cited by more papers than this say nothing about relatedness


def s2_keys(ids: pd.Series) -> np.ndarray:
    """First 16 hex digits of Semantic Scholar ids as numbers; 0 when there is no id."""
    return np.array([int(s[:16], 16) if s else 0 for s in ids.fillna("").astype(str)], dtype=np.uint64)


def load_vectors(results: str, arxiv_ids: pd.Series) -> np.ndarray:
    want = hashlib.sha256("\n".join(arxiv_ids).encode()).hexdigest()
    parts = [(load_json(p), os.path.dirname(p)) for p in glob.glob(os.path.join(results, "embed-*", "shard.json"))]
    parts.sort(key=lambda p: p[0]["from"])
    if not parts or [p[0]["shard"] for p in parts] != list(range(parts[0][0]["of"])):
        raise SystemExit(f"vector parts are missing in {results}")
    if any(p[0]["papers_sha256"] != want for p in parts):
        raise SystemExit("the vectors were made from a different paper list")
    files = [f for _, d in parts for f in sorted(glob.glob(os.path.join(d, "vec-*.npy")))]
    v = np.concatenate([np.load(f) for f in files])
    if len(v) != len(arxiv_ids):
        raise SystemExit(f"{len(v)} vectors for {len(arxiv_ids)} papers")
    return v


def read_references(cfg: Config, arxiv_ids: pd.Series) -> Tuple[np.ndarray, np.ndarray]:
    """Every reference of a collection paper as (row of the citing paper, key of the cited work), no repeats."""
    row = pd.Series(np.arange(len(arxiv_ids), dtype=np.int32), index=arxiv_ids.to_numpy())
    src, key = [], []
    for df in iter_refs(cfg, ["arxiv_id", "ref_s2"]):
        r = row.reindex(df["arxiv_id"]).to_numpy()
        k = s2_keys(df["ref_s2"])
        ok = ~np.isnan(r) & (k > 0)
        pair = np.unique(np.stack([r[ok].astype(np.uint64), k[ok]], axis=1), axis=0)
        src.append(pair[:, 0].astype(np.int32))
        key.append(pair[:, 1])
    if not src:
        return np.zeros(0, np.int32), np.zeros(0, np.uint64)
    return np.concatenate(src), np.concatenate(key)


def _work_details(cfg: Config, keys: np.ndarray) -> pd.DataFrame:
    """Title, year, ids and citation count of the works in ``keys`` (sorted), from the reference files."""
    found = np.zeros(len(keys), dtype=bool)
    rows: List[pd.DataFrame] = []
    for df in iter_refs(cfg, ["ref_s2", "ref_arxiv", "ref_doi", "title", "year", "citations"]):
        k = s2_keys(df["ref_s2"])
        pos = np.minimum(np.searchsorted(keys, k), len(keys) - 1)
        new = (keys[pos] == k) & ~found[pos]
        df = df[new].assign(pos=pos[new]).drop_duplicates("pos")
        found[df["pos"].to_numpy()] = True
        rows.append(df)
    out = pd.concat(rows, ignore_index=True).sort_values("pos", ignore_index=True)
    return pd.DataFrame({"work_id": out["ref_s2"], "arxiv_id": out["ref_arxiv"].fillna(""), "doi": out["ref_doi"].fillna(""),
                         "title": out["title"].fillna(""), "year": out["year"].fillna(0).astype(int),
                         "cited_by_count": out["citations"].fillna(0).astype(int)})


def shared_references(src: np.ndarray, work: np.ndarray, n: int, n_works: int, *, top: int = SHARED_TOP,
                      block: int = 2000) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Strongest shared-reference partners of each paper as (paper, partner, number in common). Partners are ranked by
    how rare the common works are, so two papers that both cite Adam do not look related."""
    import scipy.sparse as sp

    size = np.bincount(work, minlength=n_works)
    ok = (size[work] > 1) & (size[work] <= HUB)
    src, work = src[ok], work[ok]
    weight = 1.0 / np.log2(1.0 + size[work])
    ones = sp.csr_matrix((np.ones(len(src), np.float32), (src, work)), shape=(n, n_works))
    rare = sp.csr_matrix((weight.astype(np.float32), (src, work)), shape=(n, n_works))
    back, back_ones = rare.T.tocsr(), ones.T.tocsr()
    out: List[Tuple[np.ndarray, np.ndarray, np.ndarray]] = []
    for s in range(0, n, block):
        score = (rare[s:s + block] @ back).tocoo()
        count = ones[s:s + block] @ back_ones
        r, c, v = score.row, score.col, score.data
        keep = r + s != c
        r, c, v = r[keep], c[keep], v[keep]
        order = np.lexsort((-v, r))
        r, c = r[order], c[order]
        if not len(r):
            continue
        first = np.r_[True, r[1:] != r[:-1]]
        rank = np.arange(len(r)) - np.maximum.accumulate(np.where(first, np.arange(len(r)), 0))
        r, c = r[rank < top], c[rank < top]
        m = np.asarray(count[r, c]).ravel()
        good = m >= SHARED_MIN
        out.append((r[good] + s, c[good], m[good]))
    if not out:
        return np.zeros(0, int), np.zeros(0, int), np.zeros(0)
    a, b, w = (np.concatenate(x) for x in zip(*out))
    return a, b, w


def build_links(cfg: Config, arxiv_ids: pd.Series, s2_ids: pd.Series, idx: np.ndarray, sim: np.ndarray) -> PaperLinks:
    n = len(arxiv_ids)
    links = PaperLinks.empty(n)
    good = (idx >= 0) & (idx != np.arange(n)[:, None])
    links.similar = csr_from_pairs(np.repeat(np.arange(n), good.sum(axis=1)), idx[good], n, sim[good].astype(np.float32))
    src, key = read_references(cfg, arxiv_ids)
    if not len(src):
        return links
    log.info("%d references of %d papers", len(src), len(np.unique(src)))

    own = s2_keys(s2_ids)
    order = np.argsort(own, kind="stable")
    at = np.minimum(np.searchsorted(own[order], key), n - 1)
    dst = np.where(own[order][at] == key, order[at], -1)
    inside = (dst >= 0) & (dst != src)
    links.cites = csr_from_pairs(src[inside], dst[inside], n)
    links.cited_by = links.cites.reverse(n)

    uniq, inv, citing = np.unique(key, return_inverse=True, return_counts=True)
    row = np.full(len(uniq), -1, dtype=np.int64)
    row[inv] = dst
    keep = (citing >= MIN_CITING) | (row >= 0)
    number = np.cumsum(keep) - 1
    works = _work_details(cfg, uniq[keep])
    works["row"], works["n_citing"] = row[keep], citing[keep]
    links.works = works[WORK_COLUMNS]
    stored = keep[inv]
    links.refs = csr_from_pairs(src[stored], number[inv][stored], n)
    a, b, m = shared_references(src, inv, n, len(uniq))
    links.shared = csr_from_pairs(a, b, n, m.astype(np.float32))
    log.info("Links: %s, %d works", links.counts(), len(works))
    return links


def name_fields(clusters: Dict[str, Dict], field_of: Dict[str, int]) -> Dict[int, str]:
    """A readable default name per field: its three biggest areas. ``field_names.json`` beside the results replaces
    these with names someone has checked."""
    names: Dict[int, List[str]] = {}
    for area, c in sorted(clusters.items(), key=lambda kv: -int(kv[1].get("size", 0))):
        head = re.split(r",| & ", str(c.get("label", "")))[0].strip()
        group = names.setdefault(int(field_of.get(area, -1)), [])
        if head and head.lower() not in (g.lower() for g in group) and len(group) < 3:
            group.append(head)
    return {f: ", ".join(g) for f, g in names.items()}


def assemble(cfg: Config, results: str, papers_path: str, out: str, embedder_dir: str) -> Dict[str, Any]:
    analysis = os.path.join(results, "analysis")
    ensure_dir(out)
    df = pd.read_parquet(papers_path)
    ids = df["arxiv_id"] = df["arxiv_id"].astype(str)
    labels = np.load(os.path.join(analysis, "labels.npy")).astype(int)
    coords = np.load(os.path.join(analysis, "coords.npy"))
    if not len(df) == len(labels) == len(coords):
        raise SystemExit("papers, areas and map positions have different lengths")

    vec = load_vectors(results, ids)
    np.save(os.path.join(out, "embeddings.npy"), vec)
    dim = vec.shape[1]
    del vec

    s2 = load_s2_papers(cfg).set_index("arxiv_id").reindex(ids)
    links = build_links(cfg, ids, s2["s2_id"].reset_index(drop=True),
                        np.load(os.path.join(analysis, "similar_idx.npy")),
                        np.load(os.path.join(analysis, "similar_sim.npy")))
    links.save(out)
    df["cluster_id"], df["x2d"], df["y2d"] = labels, coords[:, 0], coords[:, 1]
    df["cited_by_count"] = s2["citations"].fillna(0).astype(int).to_numpy()
    df["reference_count"] = s2["n_refs"].fillna(0).astype(int).to_numpy()
    df["venue"] = s2["venue"].fillna("").to_numpy()
    df.to_parquet(os.path.join(out, "papers.parquet"), index=False)

    areas = load_json(os.path.join(analysis, "areas.json"))
    clusters = load_json(os.path.join(analysis, "clusters.json"))
    names = name_fields(clusters, areas["field_of"])
    checked = os.path.join(results, "field_names.json")
    if os.path.exists(checked):
        names.update({int(k): v for k, v in load_json(checked).items()})
    growth = load_json(os.path.join(analysis, "growth.json"))
    for key, c in clusters.items():
        c["field"] = names.get(int(areas["field_of"].get(key, -1)), "")
        if key in growth:
            c["growth"] = growth[key]
    save_json(clusters, os.path.join(out, "clusters.json"))
    save_json(growth, os.path.join(out, "growth.json"))
    save_json([], os.path.join(out, "sparse.json"))
    shutil.copy2(os.path.join(analysis, "acronyms.json"), out)
    shutil.copy2(os.path.join(analysis, STATEMENTS_PARQUET), out)
    for folder, src in ((TAGS_DIR, os.path.join(analysis, TAGS_DIR)), ("serve", os.path.join(analysis, "serve")),
                        ("embedder", embedder_dir)):
        shutil.copytree(src, os.path.join(out, folder), dirs_exist_ok=True)

    emb = load_json(os.path.join(out, "embedder", "embedder_meta.json"))
    known = s2["s2_id"].fillna("") != ""
    counts = {"papers": len(df), "clusters": len(clusters), "noise": int((labels < 0).sum()), "embedding_dim": dim,
              "with_references": int((links.refs.degree() > 0).sum()), "works": len(links.works), **links.counts()}
    save_json({"pipeline_version": "3.0.0", "generated_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
               "environment": "production", "embedding_model": f"{emb['model_name']}@{emb['model_revision']}",
               "snapshot": {"source": "arxiv", "n_papers": len(df), "sampling": "none",
                            "earliest_included_date": str(df["date"].min())[:10],
                            "latest_included_date": str(df["date"].max())[:10]},
               "citations": {"source": "semantic_scholar", "checked": int(s2["n_refs"].notna().sum()),
                             "matched": int(known.sum())},
               "areas": areas["stats"], "counts": counts}, os.path.join(out, "meta.json"))
    return counts


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None)
    ap.add_argument("--results", required=True)
    ap.add_argument("--papers", default="data/build/inputs/papers.parquet")
    ap.add_argument("--embedder", required=True, help="embedder folder of a release that uses the same model")
    ap.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    print(assemble(load_config(a.config), a.results, a.papers, a.out, a.embedder))
    build(a.out)
    write_checksums(a.out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
