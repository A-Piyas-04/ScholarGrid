"""Disk-backed files the app serves large releases from.

A release stores compact, portable files (``papers.parquet``, float16 ``embeddings.npy``). Reading those
into memory is fine for 50,000 papers and too much for 450,000, so this module derives files that can be
used straight from disk, in ``<release>/serve/``:

* ``papers.arrow``  - every column uncompressed; text stays on disk until a row is read,
* ``vectors.npy``   - float32 vectors, so scanning the whole collection takes tens of milliseconds,
* ``bm25_*``        - the keyword index as plain arrays,
* ``phrases.db``    - the exact-phrase index (SQLite FTS5).

Everything here can be rebuilt from the release; a release without the folder loads the older way.

    python -m scholargrid.serving build <release dir> [--parts bm25,phrases]
"""
from __future__ import annotations

import argparse
import os
import time
from typing import Any, Iterator, List, Optional, Sequence

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.ipc as ipc
import pyarrow.parquet as pq

from .bm25 import BM25Index
from .phrase import PHRASE_DB, DiskPhraseIndex
from .utils import ensure_dir, get_logger, replace_file

log = get_logger("serving")

SERVE_DIR = "serve"
PAPERS_ARROW = "papers.arrow"
VECTORS_NPY = "vectors.npy"
PARTS = ("papers", "vectors", "bm25", "phrases")
_PART_FILE = {"papers": PAPERS_ARROW, "vectors": VECTORS_NPY, "bm25": "bm25_vocab.json", "phrases": PHRASE_DB}
# Kept in the release's parquet and as link arrays; not needed as text by the app.
_DROP = ("references",)
BM25_MAX_FEATURES = 400_000


def serve_dir(release: str) -> str:
    return os.path.join(release, SERVE_DIR)


def _normalized(table: pa.Table) -> pa.Table:
    """The defaults :func:`scholargrid.artifacts.load_papers` applies, done in Arrow to stay small."""
    from .artifacts import _OPTIONAL_DEFAULTS

    table = table.drop_columns([c for c in _DROP if c in table.column_names]).replace_schema_metadata(None)
    for name, default in _OPTIONAL_DEFAULTS.items():
        if name in _DROP:
            continue
        if name not in table.column_names:
            table = table.append_column(name, pa.array(np.full(len(table), default)) if not isinstance(default, str)
                                        else pa.repeat(pa.scalar(default, pa.string()), len(table)))
        elif table.column(name).null_count:
            i = table.column_names.index(name)
            table = table.set_column(i, name, pc.fill_null(table.column(name), default))
    fields = []
    for f in table.schema:
        kind = f.type
        if pa.types.is_string(kind):
            kind = pa.large_string()
        elif pa.types.is_timestamp(kind) or pa.types.is_date(kind):
            kind = pa.timestamp("ns")
        elif f.name in ("cited_by_count", "reference_count"):
            kind = pa.int64()
        fields.append(pa.field(f.name, kind))
    return table.cast(pa.schema(fields), safe=False)


def write_papers(table: pa.Table, path: str) -> None:
    """One uncompressed Arrow record batch, so any row can be read without touching the others."""
    table = _normalized(table).combine_chunks()
    with pa.OSFile(path + ".tmp", "wb") as sink, ipc.new_file(sink, table.schema) as w:
        w.write_table(table)
    replace_file(path + ".tmp", path)


class PaperTexts(Sequence[str]):
    """``title. abstract`` per paper, read from disk slice by slice."""

    def __init__(self, df: pd.DataFrame):
        self.df = df

    def __len__(self) -> int:
        return len(self.df)

    def __getitem__(self, key: Any) -> Any:
        from .embeddings import paper_text

        if isinstance(key, slice):
            return paper_text(self.df.iloc[key])
        return paper_text(self.df.iloc[[key]])[0]


def _column(df: pd.DataFrame, name: str, chunk: int = 20000) -> Iterator[str]:
    for s in range(0, len(df), chunk):
        yield from df[name].iloc[s:s + chunk].tolist()


def read_papers(path: str) -> pd.DataFrame:
    """The table with its text columns still on disk (memory-mapped)."""
    text = pd.StringDtype("pyarrow", na_value=np.nan)
    table = ipc.open_file(pa.memory_map(path)).read_all()
    return table.to_pandas(types_mapper=lambda t: text if pa.types.is_large_string(t) else None, split_blocks=True)


def write_vectors(embeddings: np.ndarray, path: str, chunk: int = 32768) -> None:
    out = np.lib.format.open_memmap(path + ".tmp", mode="w+", dtype=np.float32, shape=embeddings.shape)
    for s in range(0, len(embeddings), chunk):
        part = np.asarray(embeddings[s:s + chunk], dtype=np.float32)
        norm = np.linalg.norm(part, axis=1, keepdims=True)
        out[s:s + chunk] = part / np.where(norm == 0, 1.0, norm)
    out.flush()
    del out
    replace_file(path + ".tmp", path)


def has_part(release: str, part: str) -> bool:
    return os.path.exists(os.path.join(serve_dir(release), _PART_FILE[part]))


def build(release: str, parts: Sequence[str] = PARTS, *, force: bool = False) -> List[str]:
    """Create the missing serving files of a release; returns the parts that were built. The two text
    indexes read from ``papers.arrow``, so that part is always made first."""
    from .artifacts import EMBEDDINGS_NPY, PAPERS_PARQUET

    want = set(parts) | ({"papers"} if set(parts) & {"bm25", "phrases"} else set())
    todo = [p for p in PARTS if p in want and not (has_part(release, p) and not (force and p in parts))]
    out = ensure_dir(serve_dir(release))
    for part in todo:
        t0 = time.time()
        if part == "papers":
            write_papers(pq.read_table(os.path.join(release, PAPERS_PARQUET)), os.path.join(out, PAPERS_ARROW))
        elif part == "vectors":
            emb = np.load(os.path.join(release, EMBEDDINGS_NPY), mmap_mode="r")
            write_vectors(emb, os.path.join(out, VECTORS_NPY))
            del emb
        else:
            df = read_papers(os.path.join(out, PAPERS_ARROW))
            if part == "bm25":
                BM25Index.build(PaperTexts(df), BM25_MAX_FEATURES).save_mmap(out)
            else:
                DiskPhraseIndex.build(out, _column(df, "title"), _column(df, "abstract"))
            del df
        log.info("Serving files: %s ready in %.0fs.", part, time.time() - t0)
    return todo


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("command", choices=["build"])
    ap.add_argument("release")
    ap.add_argument("--parts", default=",".join(PARTS))
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args(argv)
    done = build(a.release, [p.strip() for p in a.parts.split(",") if p.strip()], force=a.force)
    print("built:", ", ".join(done) or "nothing (already present)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
