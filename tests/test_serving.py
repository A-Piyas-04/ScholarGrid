"""Disk-backed serving files and link arrays give the same answers as the in-memory versions."""
import numpy as np
import pandas as pd
import pytest

from scholargrid import serving
from scholargrid.artifacts import IdIndex, load_papers
from scholargrid.bm25 import BM25Index
from scholargrid.links import NeighborView, PaperLinks, csr_from_pairs
from scholargrid.phrase import DiskPhraseIndex, PhraseIndex
from scholargrid.search import search
from scholargrid.utils import l2_normalize, similarities

WORDS = ["graph", "neural", "network", "attention", "model", "language", "retrieval", "debt", "technical", "code",
         "review", "image", "diffusion", "learning", "policy", "reward", "robot", "speech", "translation"]


@pytest.fixture(scope="module")
def corpus():
    rng = np.random.default_rng(1)
    n = 300
    return pd.DataFrame({
        "arxiv_id": [f"2401.{i:05d}" for i in range(n)],
        "title": [" ".join(rng.choice(WORDS, 5)) for _ in range(n)],
        "abstract": [" ".join(rng.choice(WORDS, 40)) + "." for _ in range(n)],
        "authors": "A. Author", "primary_category": rng.choice(["cs.LG", "cs.CL"], n),
        "date": pd.date_range("2024-01-01", periods=n), "cluster_id": rng.integers(-1, 4, n),
        "x2d": 0.0, "y2d": 0.0, "cited_by_count": rng.integers(0, 40, n), "venue": [None, "ACL"] * (n // 2),
        "references": "W1 W2",
    })


@pytest.fixture(scope="module")
def release(corpus, tmp_path_factory):
    d = tmp_path_factory.mktemp("rel")
    corpus.to_parquet(d / "papers.parquet", index=False)
    rng = np.random.default_rng(2)
    np.save(d / "embeddings.npy", l2_normalize(rng.standard_normal((len(corpus), 16))).astype(np.float16))
    assert serving.build(str(d)) == list(serving.PARTS)
    assert serving.build(str(d)) == []          # nothing left to do
    return str(d)


def test_papers_read_from_disk_match(corpus, release):
    df = load_papers(release)
    assert df["abstract"].tolist() == corpus["abstract"].tolist()
    assert df["venue"].tolist()[:2] == ["", "ACL"]           # missing text becomes empty, as in the older loader
    assert "references" not in df.columns and df["date"].max() == corpus["date"].max()


@pytest.mark.parametrize("phrases", [["graph neural network"], ["technical debt", "code review"], ["model"],
                                     ["reward robot speech"], ["not there"]])
def test_phrase_levels_match_the_in_memory_index(corpus, release, phrases):
    disk = DiskPhraseIndex.load(serving.serve_dir(release), len(corpus))
    mem = PhraseIndex.from_frame(corpus)
    a, b = disk.levels(phrases), mem.levels(phrases)
    assert (a[(b > 0) & (b < 3)] == b[(b > 0) & (b < 3)]).all()       # phrase hits are identical
    assert set(np.flatnonzero(a)) <= set(np.flatnonzero(b))           # "nearby" only ignores title-to-abstract spans
    mask = np.arange(len(corpus)) % 2 == 0
    assert not disk.levels(phrases, mask)[~mask].any()
    assert DiskPhraseIndex.load(serving.serve_dir(release), 5) is None


def test_keyword_scores_match(corpus, release):
    texts = (corpus["title"] + ". " + corpus["abstract"]).tolist()
    mem, disk = BM25Index.build(texts), BM25Index.load_mmap(serving.serve_dir(release))
    chunked = BM25Index._build_chunked(texts, 200000, chunk=70)
    for q in ("graph neural network", "technical debt", "unknown"):
        assert np.allclose(mem.scores(q), disk.scores(q)) and np.allclose(mem.scores(q), chunked.scores(q))


def test_search_gives_the_same_list(corpus, release):
    vec = np.load(f"{release}/embeddings.npy").astype(np.float32)
    q = vec[3]

    class Emb:
        def encode_query(self, text):
            return q

    labels = corpus["cluster_id"].to_numpy()
    texts = (corpus["title"] + ". " + corpus["abstract"]).tolist()
    a = search("technical debt", Emb(), vec, corpus, labels, {}, bm25=BM25Index.build(texts),
               phrase_index=PhraseIndex.from_frame(corpus))
    sd = serving.serve_dir(release)
    b = search("technical debt", Emb(), np.load(f"{sd}/vectors.npy", mmap_mode="r"), load_papers(release), labels, {},
               bm25=BM25Index.load_mmap(sd), phrase_index=DiskPhraseIndex.load(sd, len(corpus)))
    exact = [r["paper_id"] for r in a["results"] if r["match_level"] in (1, 2)]
    assert exact and exact == [r["paper_id"] for r in b["results"] if r["match_level"] in (1, 2)]


def test_half_precision_scan_matches():
    m = l2_normalize(np.random.default_rng(0).standard_normal((40000, 8)))
    assert np.allclose(similarities(m.astype(np.float16), m[1], chunk=4096), m @ m[1], atol=2e-3)


def test_id_lookup(corpus):
    ids = IdIndex(corpus["arxiv_id"])
    assert ids.get("2401.00007") == 7 and ids.get("2401.0000712345") is None and "nope" not in ids


def test_links_among_and_persistence(tmp_path):
    n = 5
    links = PaperLinks.empty(n)
    links.cites = csr_from_pairs(np.array([0, 0, 3]), np.array([1, 2, 0]), n)
    links.cited_by = links.cites.reverse(n)
    links.similar = csr_from_pairs(np.array([0, 1, 1, 4]), np.array([1, 0, 2, 3]), n, np.array([.9, .9, .5, .7]))
    links.save(str(tmp_path))
    back = PaperLinks.load(str(tmp_path), n)
    assert PaperLinks.load(str(tmp_path), n + 1) is None
    assert back.cited_by.row(0).tolist() == [3]
    got = back.among([0, 1, 3], ("cites", "similar"))
    assert got["cites"] == [[0, 1, 1.0], [2, 0, 1.0]]          # direction kept: 0 cites 1, 3 cites 0
    assert got["similar"] == [[0, 1, 0.9]]                     # each pair once
    assert back.among([0, 1, 2], ("similar",), per_paper=1)["similar"] == [[0, 1, 0.9]]
    assert NeighborView(back.similar)["1"] == [[0, 0.9], [2, 0.5]]


def test_links_from_an_older_release():
    df = pd.DataFrame({"openalex_id": ["W1", "W2", "W3"], "references": ["W2 W9", "", "W1 W2"]})
    links = PaperLinks.from_legacy(df, [[0, 2, 0.8, 2], [0, 1, 0.5]], {"0": [[2, 0.8]], "1": []})
    assert links.cites.row(2).tolist() == [0, 1] and links.cited_by.row(1).tolist() == [0, 2]
    assert links.shared.row(2).tolist() == [0] and links.similar.row(0).tolist() == [2]
