"""Jobs for Claude's cloud machines (4 CPUs, 16 GB, no GPU). See Docs/web-app/CLOUD_PIPELINE.md.

    python cloud/jobs.py fetch                          # inputs from the public GitHub release
    python cloud/jobs.py bench                          # which runtime embeds fastest, with the same vectors
    python cloud/jobs.py finetune                       # fine-tuning trial + vectors for the comparison
    python cloud/jobs.py embed                          # the whole collection (about 75 min); resumable
    python cloud/jobs.py analyze                        # areas, map, keyword index, names, trends
    python cloud/jobs.py publish --name <job>           # send finished files back

Every job skips work that is already on disk and publishes as it goes, because a cloud machine may be paused or
replaced at any time. Nothing here needs a key, and inputs contain only public arXiv text and an open model.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request
from typing import Any, Dict, List, Sequence

import numpy as np

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, REPO)
SLUG = os.environ.get("SG_SLUG", "A-Piyas-04/ScholarGrid")
TAG = os.environ.get("SG_INPUT_TAG", "collection-inputs-1")
WORK = os.environ.get("SG_WORK", os.path.join(os.path.expanduser("~"), "sg-work"))
IN, OUT = os.path.join(WORK, "in"), os.path.join(WORK, "out")
INPUTS = ("papers.parquet", "model.tar.gz", "tag_names.json")
CHUNK = 10_000
PART = 45 * 1024 * 1024          # GitHub refuses files over 100 MB and warns above 50
QUERY_PREFIX = "Represent this sentence for searching relevant passages: "


def say(*a: Any) -> None:
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def save(path: str, data: Any) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=1, default=float)
    os.replace(path + ".tmp", path)


# -- inputs ------------------------------------------------------------------------------------
def fetch() -> None:
    os.makedirs(IN, exist_ok=True)
    for name in INPUTS:
        dst = os.path.join(IN, name)
        if not os.path.exists(dst):
            url = f"https://github.com/{SLUG}/releases/download/{TAG}/{name}"
            say("downloading", name)
            with urllib.request.urlopen(url, timeout=120) as r, open(dst + ".tmp", "wb") as fh:
                shutil.copyfileobj(r, fh, 1 << 20)
            os.replace(dst + ".tmp", dst)
    if not os.path.isdir(os.path.join(IN, "model")):
        with tarfile.open(os.path.join(IN, "model.tar.gz")) as tf:
            tf.extractall(IN, filter="data")
    say("inputs ready in", IN)


def papers(limit: int = 0, columns: Sequence[str] = ()) -> Any:
    import pandas as pd

    fetch()
    df = pd.read_parquet(os.path.join(IN, "papers.parquet"), columns=list(columns) or None)
    return df.iloc[np.linspace(0, len(df) - 1, limit).astype(int)].reset_index(drop=True) if limit else df


def texts_of(df: Any) -> List[str]:
    from scholargrid.embeddings import paper_text

    return paper_text(df)


# -- embedding ---------------------------------------------------------------------------------
def encoder(kind: str, path: str = "") -> Any:
    import torch
    from sentence_transformers import SentenceTransformer

    torch.set_num_threads(os.cpu_count() or 4)
    path = path or os.path.join(IN, "model")
    if kind in ("torch", "bf16"):
        m = SentenceTransformer(path, device="cpu",
                                model_kwargs={"torch_dtype": torch.bfloat16} if kind == "bf16" else {})
    else:
        m = SentenceTransformer(path, device="cpu", backend=kind)          # onnx | openvino
    m.max_seq_length = 256
    return m


def encode(model: Any, texts: List[str], batch: int = 32) -> np.ndarray:
    v = model.encode(texts, batch_size=batch, show_progress_bar=False, convert_to_numpy=True).astype(np.float32)
    return v / np.linalg.norm(v, axis=1, keepdims=True)


def bench(n: int) -> None:
    texts = texts_of(papers(n))
    ref, rows = None, []
    for kind in ("torch", "bf16", "onnx", "openvino"):
        try:
            m = encoder(kind)
            encode(m, texts[:64])
            t = time.time()
            v = encode(m, texts)
            speed = len(texts) / (time.time() - t)
        except Exception as exc:
            rows.append({"runtime": kind, "error": f"{type(exc).__name__}: {exc}"[:200]})
            say(rows[-1])
            continue
        ref = v if ref is None else ref
        rows.append({"runtime": kind, "papers_per_s": round(speed, 1), "min_cosine": round(float((v * ref).sum(1).min()), 5)})
        say(rows[-1])
    with open("/proc/cpuinfo", encoding="utf-8") as fh:
        cpu = next((ln.split(":")[1].strip() for ln in fh if ln.startswith("model name")), "")
    save(os.path.join(OUT, "bench.json"), {"cpu": cpu, "cores": os.cpu_count(), "papers": n, "runtimes": rows})


def embed(shard: int, of: int, kind: str, limit: int, model_path: str) -> None:
    df = papers(limit, ("arxiv_id", "title", "abstract"))
    lo, hi = len(df) * shard // of, len(df) * (shard + 1) // of
    out = os.path.join(OUT, f"embed-{shard}")
    if not limit and not os.path.isdir(out):
        try:                                     # a replaced machine continues from what was already sent back
            receive(f"embed-{shard}")
        except subprocess.CalledProcessError:
            say("nothing published yet; starting from the first paper")
    os.makedirs(out, exist_ok=True)
    model, t0, done = None, time.time(), 0
    starts = list(range(lo, hi, CHUNK))
    for n, s in enumerate(starts):
        path = os.path.join(out, f"vec-{s:07d}.npy")
        if os.path.exists(path):
            continue
        model = model or encoder(kind, model_path)
        part = df.iloc[s:min(s + CHUNK, hi)]
        v = encode(model, texts_of(part)).astype(np.float16)
        with open(path + ".tmp", "wb") as fh:
            np.save(fh, v)
        os.replace(path + ".tmp", path)
        done += len(part)
        rate = done / (time.time() - t0)
        say(f"shard {shard}: {min(s + CHUNK, hi) - lo} / {hi - lo} papers, {rate:.1f}/s, "
            f"about {(hi - s - len(part)) / rate / 60:.0f} min left")
        if not limit and (n % 3 == 2 or s == starts[-1]):
            publish(f"embed-{shard}")
    ids = hashlib.sha256("\n".join(df["arxiv_id"]).encode()).hexdigest()
    save(os.path.join(out, "shard.json"), {"shard": shard, "of": of, "from": lo, "to": hi, "papers_sha256": ids,
                                           "runtime": kind, "seconds": round(time.time() - t0)})
    if not limit:
        publish(f"embed-{shard}")


# -- fine-tuning trial ---------------------------------------------------------------------------
def finetune(pairs: int, pool: int) -> None:
    """Train title -> abstract on papers from 2024 on; write both models' vectors for a pool of 2023 papers.
    The decision is made later with held-out citation links, which never leave the owner's computer."""
    import torch
    from sentence_transformers import InputExample, losses
    from torch.utils.data import DataLoader

    out = os.path.join(OUT, "finetune")
    os.makedirs(out, exist_ok=True)
    df = papers(columns=("arxiv_id", "title", "abstract", "primary_category", "date"))
    rng = np.random.default_rng(42)
    old = np.flatnonzero((df["date"] < "2023-07-01") & df["primary_category"].isin(["cs.CL", "cs.LG", "cs.CV", "cs.IR"]))
    test = np.sort(rng.choice(old, min(pool, len(old)), replace=False))
    train = rng.choice(np.flatnonzero(df["date"] >= "2024-01-01"), pairs, replace=False)
    save(os.path.join(out, "pool_ids.json"), df["arxiv_id"].iloc[test].tolist())
    sample = texts_of(df.iloc[test])
    if not os.path.exists(os.path.join(out, "pool_base.npy")):
        np.save(os.path.join(out, "pool_base.npy"), encode(encoder("torch"), sample).astype(np.float16))
        say("base vectors done")
    torch.manual_seed(42)
    model = encoder("torch")
    model.max_seq_length = 128
    ex = [InputExample(texts=[QUERY_PREFIX + t, a]) for t, a in zip(df["title"].iloc[train], df["abstract"].iloc[train])]
    loader: Any = DataLoader(ex, shuffle=True, batch_size=32)  # type: ignore[arg-type]
    t0 = time.time()
    model.fit([(loader, losses.MultipleNegativesRankingLoss(model))], epochs=1, warmup_steps=len(loader) // 10,
              optimizer_params={"lr": 1e-5}, show_progress_bar=False)
    say(f"trained on {pairs} pairs in {time.time() - t0:.0f}s")
    model.max_seq_length = 256
    model.save(os.path.join(out, "model"))
    np.save(os.path.join(out, "pool_tuned.npy"), encode(model, sample).astype(np.float16))
    save(os.path.join(out, "finetune.json"), {"pairs": pairs, "pool": len(test), "epochs": 1, "lr": 1e-5, "batch": 32,
                                              "loss": "MultipleNegativesRanking(title -> abstract)", "seed": 42,
                                              "train_seconds": round(time.time() - t0)})


# -- analysis ------------------------------------------------------------------------------------
def _vectors(df: Any, limit: int, of: int) -> np.ndarray:
    for s in range(0 if limit else of):
        if not os.path.exists(os.path.join(OUT, f"embed-{s}", "shard.json")):
            receive(f"embed-{s}")
    files = sorted(os.path.join(r, f) for r, _, fs in os.walk(OUT) for f in fs if f.startswith("vec-"))
    files = list({os.path.basename(f): f for f in files}.values())
    v = np.concatenate([np.load(f) for f in sorted(files, key=os.path.basename)]).astype(np.float32)
    if len(v) != len(df):
        raise SystemExit(f"{len(v)} vectors for {len(df)} papers; a shard is missing")
    return v / np.linalg.norm(v, axis=1, keepdims=True)


def analyze(limit: int, areas: int, of: int) -> None:
    from scholargrid.acronyms import mine
    from scholargrid.bm25 import BM25Index
    from scholargrid.communities import find_areas, knn
    from scholargrid.config import load_config
    from scholargrid.growth import compute_growth
    from scholargrid.labeling import generate_labels
    from scholargrid.serving import BM25_MAX_FEATURES
    from scholargrid.tagging import tag_papers

    cfg = load_config()
    out = os.path.join(OUT, "analysis")
    os.makedirs(out, exist_ok=True)
    df = papers(limit)
    x = _vectors(df, limit, of)
    times: Dict[str, float] = {}

    def done(name: str) -> bool:
        return os.path.exists(os.path.join(out, name))

    def timed(name: str, t: float) -> None:
        times[name] = round(time.time() - t, 1)
        say(name, "took", times[name], "s")

    t = time.time()
    if not done("similar_idx.npy"):
        idx, sim = knn(x, 20)
        np.save(os.path.join(out, "similar_sim.npy"), sim.astype(np.float16))
        np.save(os.path.join(out, "similar_idx.npy"), idx)
        timed("neighbours", t)
    idx = np.load(os.path.join(out, "similar_idx.npy"))
    sim = np.load(os.path.join(out, "similar_sim.npy")).astype(np.float32)
    if not done("labels.npy"):
        t = time.time()
        small = min(1.0, len(df) / 200_000)
        labels, field_of, stats = find_areas(idx, sim, target=max(8, int(areas * small)),
                                             min_size=max(20, int(200 * small)), fields=28)
        save(os.path.join(out, "areas.json"), {"field_of": field_of, "stats": stats})
        np.save(os.path.join(out, "labels.npy"), labels.astype(np.int32))
        timed("areas", t)
    labels = np.load(os.path.join(out, "labels.npy")).astype(int)
    if not done("clusters.json"):
        t = time.time()
        # Names come from word counts per area, so the most central papers of each area are plenty.
        rows = []
        for c in range(labels.max() + 1):
            r = np.flatnonzero(labels == c)
            mid = x[r].mean(axis=0)
            rows.append(r[np.argsort(-(x[r] @ mid))[:1500]])
        pick = np.concatenate(rows)
        meta = generate_labels(df.iloc[pick].reset_index(drop=True), x[pick], labels[pick], cfg)
        sizes = np.bincount(labels[labels >= 0])
        for c, m in meta.items():
            m["size"] = int(sizes[c])
            m["top_categories"] = df["primary_category"][labels == c].value_counts().head(5).to_dict()
        save(os.path.join(out, "clusters.json"), {str(k): v for k, v in meta.items()})
        timed("names", t)
    if not done("growth.json"):
        t = time.time()
        save(os.path.join(out, "growth.json"), compute_growth(df, labels, cfg))
        timed("trends", t)
    if not done("coords.npy"):
        t = time.time()
        np.save(os.path.join(out, "coords.npy"), _project(x, idx, sim).astype(np.float32))
        timed("map", t)
    if not done("open_statements.parquet"):
        t = time.time()
        with open(os.path.join(IN, "tag_names.json"), encoding="utf-8") as fh:
            tags, states = tag_papers(df, json.load(fh), workers=os.cpu_count() or 4)
        tags.save(out)
        states.to_parquet(os.path.join(out, "open_statements.parquet"), index=False)
        timed("tags", t)
    if not done("acronyms.json"):
        t = time.time()
        save(os.path.join(out, "acronyms.json"), {a: f for a, f in mine(df["abstract"]).items() if sum(f.values()) > 1})
        timed("acronyms", t)
    if not done("serve/bm25_vocab.json"):
        t = time.time()
        BM25Index.build(texts_of(df), BM25_MAX_FEATURES).save_mmap(os.path.join(out, "serve"))
        timed("keyword index", t)
    save(os.path.join(out, "analysis.json"), {"papers": len(df), "seconds": times,
                                              "papers_sha256": hashlib.sha256("\n".join(df["arxiv_id"]).encode()).hexdigest()})
    if not limit:
        publish("analysis")


def _project(x: np.ndarray, idx: np.ndarray, sim: np.ndarray) -> np.ndarray:
    import umap

    n = len(x)
    self_idx = np.hstack([np.arange(n)[:, None], idx[:, :14]]).astype(np.int64)
    dist = np.hstack([np.zeros((n, 1)), 1 - np.clip(sim[:, :14], 0, 1)]).astype(np.float32)
    return umap.UMAP(n_neighbors=15, min_dist=0.1, metric="cosine", init="pca", low_memory=True, n_epochs=200,
                     precomputed_knn=(self_idx, dist, None), n_jobs=-1).fit_transform(x)


# -- results ------------------------------------------------------------------------------------
def _git(*args: str, cwd: str = REPO) -> str:
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def publish(name: str) -> None:
    """Commit ``out/<name>`` (large files split) to the branch ``claude/artifacts-<name>`` and push it."""
    src = os.path.join(OUT, name)
    branch, tree = f"claude/artifacts-{name}", os.path.join(WORK, "push", name)
    if not os.path.isdir(tree):
        os.makedirs(os.path.dirname(tree), exist_ok=True)
        _git("worktree", "prune")
        _git("worktree", "add", "--force", "--detach", tree, "HEAD")
        _git("checkout", "--orphan", branch, cwd=tree)
        _git("rm", "-rfq", "--cached", ".", cwd=tree)
        for f in os.listdir(tree):
            if f != ".git":
                p = os.path.join(tree, f)
                shutil.rmtree(p) if os.path.isdir(p) else os.remove(p)
    manifest: Dict[str, Any] = {}
    for root, _, files in os.walk(src):
        for f in sorted(files):
            if f.endswith(".tmp"):
                continue
            p = os.path.join(root, f)
            rel = os.path.relpath(p, src).replace("\\", "/")
            with open(p, "rb") as fh:
                h, parts = hashlib.sha256(), 0
                while block := fh.read(PART):
                    h.update(block)
                    dst = os.path.join(tree, f"{rel}.part{parts:03d}")
                    if not (os.path.exists(dst) and os.path.getsize(dst) == len(block) and not rel.endswith(".json")):
                        os.makedirs(os.path.dirname(dst), exist_ok=True)
                        with open(dst, "wb") as w:
                            w.write(block)
                    parts += 1
            manifest[rel] = {"parts": parts, "sha256": h.hexdigest(), "bytes": os.path.getsize(p)}
    save(os.path.join(tree, "manifest.json"), manifest)
    _git("add", "-A", "-f", cwd=tree)
    if _git("status", "--porcelain", cwd=tree):
        _git("-c", "user.name=ScholarGrid cloud job", "-c", "user.email=noreply@anthropic.com", "commit", "-qm",
             f"Cloud results: {name}", cwd=tree)
    for attempt in range(4):
        try:
            _git("push", "-q", "--force", "origin", f"HEAD:refs/heads/{branch}", cwd=tree)
            say(f"published {len(manifest)} files to {branch}")
            return
        except subprocess.CalledProcessError as exc:
            say("push failed:", exc.stderr[-300:])
            time.sleep(20 * (attempt + 1))
    say("Could not push; the files are still in", src)


def receive(name: str, dest: str = "") -> str:
    """Rebuild a published folder from its branch, checking every file."""
    dest = dest or os.path.join(OUT, name)
    branch = f"claude/artifacts-{name}"
    _git("fetch", "-q", "--depth", "1", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}")
    tmp = os.path.join(WORK, "recv", name)
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    tar = os.path.join(tmp, "a.tar")
    _git("archive", "-o", tar, f"origin/{branch}")
    with tarfile.open(tar) as tf:
        tf.extractall(tmp, filter="data")
    os.remove(tar)
    with open(os.path.join(tmp, "manifest.json"), encoding="utf-8") as fh:
        manifest = json.load(fh)
    for rel, info in manifest.items():
        dst = os.path.join(dest, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        h = hashlib.sha256()
        with open(dst + ".tmp", "wb") as out:
            for i in range(info["parts"]):
                with open(os.path.join(tmp, f"{rel}.part{i:03d}"), "rb") as fh:
                    block = fh.read()
                h.update(block)
                out.write(block)
        if h.hexdigest() != info["sha256"]:
            raise SystemExit(f"{name}/{rel} is damaged")
        os.replace(dst + ".tmp", dst)
    shutil.rmtree(tmp, ignore_errors=True)
    say(f"received {len(manifest)} files into {dest}")
    return dest


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("job", choices=["fetch", "bench", "finetune", "embed", "analyze", "publish", "receive"])
    ap.add_argument("--shard", type=int, default=0)
    ap.add_argument("--of", type=int, default=1, help="split the embedding over this many machines")
    ap.add_argument("--runtime", default="bf16", help="torch | bf16 (3x faster here, cosine above 0.9999)")
    ap.add_argument("--model", default="", help="another model folder (a fine-tuned one)")
    ap.add_argument("--limit", type=int, default=0, help="use an even sample of this many papers (trial run)")
    ap.add_argument("--n", type=int, default=512, help="bench: papers; finetune: training pairs")
    ap.add_argument("--pool", type=int, default=6000, help="finetune: papers to compare the two models on")
    ap.add_argument("--areas", type=int, default=250)
    ap.add_argument("--name", default="")
    ap.add_argument("--dest", default="")
    a = ap.parse_args()
    if a.job == "fetch":
        fetch()
    elif a.job == "bench":
        bench(a.n)
    elif a.job == "finetune":
        finetune(a.n, a.pool)
    elif a.job == "embed":
        embed(a.shard, a.of, a.runtime, a.limit, a.model)
    elif a.job == "analyze":
        analyze(a.limit, a.areas, a.of)
    elif a.job == "publish":
        publish(a.name)
    else:
        receive(a.name, a.dest)


if __name__ == "__main__":
    main()
