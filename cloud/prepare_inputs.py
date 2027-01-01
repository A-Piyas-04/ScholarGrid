"""Pack what the cloud jobs need, from files on this computer: public arXiv records, the open embedding model and a
plain list of method/task/dataset names. No citation data, keys, quotes or app data.

    python cloud/prepare_inputs.py <output folder>
"""
from __future__ import annotations

import json
import os
import sys
import tarfile

import pandas as pd
import pyarrow.parquet as pq

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, REPO)
COLUMNS = ["arxiv_id", "title", "abstract", "authors", "categories", "primary_category", "date", "first_submitted",
           "last_updated", "doi", "journal_ref", "license", "year_month", "sample_weight"]


def main(out: str, source: str = os.path.join(REPO, "data", "build", "recent.parquet")) -> None:
    from scholargrid.config import load_config
    from scholargrid.release import resolve_bundle_dir
    from scholargrid.tagging import common_words, load_vocab
    from scholargrid.utils import load_json

    os.makedirs(out, exist_ok=True)
    cfg = load_config()
    table = pq.read_table(source, columns=COLUMNS).replace_schema_metadata(None)
    pq.write_table(table, os.path.join(out, "papers.parquet"), compression="zstd", compression_level=12)
    sample = pd.Series(table.column("abstract")[::25].to_pylist())
    names = load_vocab(load_json(os.path.join(resolve_bundle_dir(cfg), "facet_vocab.json")), common=common_words(sample))
    with open(os.path.join(out, "tag_names.json"), "w", encoding="utf-8") as fh:
        json.dump(names, fh, ensure_ascii=False)

    from sentence_transformers import SentenceTransformer

    e = cfg["embedding"]
    folder = os.path.join(out, "model")
    SentenceTransformer(e["model_name"], revision=e["model_revision"], device="cpu",
                        local_files_only=True).save(folder, create_model_card=False)
    with tarfile.open(os.path.join(out, "model.tar.gz"), "w:gz", compresslevel=3) as tf:
        tf.add(folder, arcname="model", filter=_anonymous)
    print(f"{table.num_rows} papers, {len(names)} names ->", out)


def _anonymous(info: tarfile.TarInfo) -> tarfile.TarInfo:
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    return info


if __name__ == "__main__":
    main(*sys.argv[1:])
