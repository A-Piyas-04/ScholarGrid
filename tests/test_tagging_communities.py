"""Names and open-problem sentences found in abstracts; research areas from the neighbour graph."""
import numpy as np
import pandas as pd
import pytest

from scholargrid import tagging as T


@pytest.fixture(scope="module")
def vocab():
    return T.load_vocab({"dataset": {"DROP": {"n_papers": 9}, "FEVER": {"n_papers": 9, "aliases": ["FEVER score"]}},
                         "method": {"FedProx": {"n_papers": 3}, "federated learning": {"n_papers": 5},
                                    "RareThing": {"n_papers": 1}}}, common={"drop"})


def test_vocabulary_keeps_one_clear_entry_per_name(vocab):
    names = {(v["facet"], v["value"]) for v in vocab}
    assert ("method", "FedProx") in names and ("dataset", "FEVER") in names
    assert ("dataset", "DROP") not in names             # an everyday word
    assert ("method", "RareThing") not in names         # seen once
    assert [f for f, v in names if v == "federated learning"] == ["method"]


def test_names_match_aliases_and_prefer_the_longest(vocab):
    df = pd.DataFrame({"arxiv_id": ["a", "b"], "title": ["Graph Neural Networks for VQA", "Construction of sets"],
                       "abstract": ["We combine GNNs with visual question-answering.", "A legal domain study."]})
    tags, _ = T.tag_papers(df, vocab)
    found = tags.frame(np.array([0, 1]), df["arxiv_id"].tolist())
    a = found[found["arxiv_id"] == "a"]
    assert set(a["value"]) == {"graph neural network", "visual question answering"}
    assert set(a["role"]) == {"title"}
    assert set(found.loc[found["arxiv_id"] == "b", "value"]) == {"law"}      # not "construction"


def test_open_problem_sentences():
    text = ("We study grasping. However, grasping of wet objects remains largely unexplored. Our method is fast. "
            "There is a lack of standard benchmarks for this setting, which slows progress.")
    got = T.find_open_statements(text)
    assert [c for c, _ in got] == ["unexplored", "lack"] and got[0][1].startswith("However, grasping")
    assert T.find_open_statements("We propose a fast method that works well on all benchmarks.") == []


def test_tags_survive_saving(tmp_path, vocab):
    df = pd.DataFrame({"arxiv_id": ["a"], "title": ["FedProx"], "abstract": ["On ImageNet."]})
    tags, _ = T.tag_papers(df, vocab)
    tags.save(str(tmp_path))
    back = T.Tags.load(str(tmp_path), 1)
    assert back.frame(np.array([0]), ["a"])["value"].tolist() == tags.frame(np.array([0]), ["a"])["value"].tolist()
    assert T.Tags.load(str(tmp_path), 2) is None


def test_areas_recover_planted_groups():
    pytest.importorskip("igraph")
    pytest.importorskip("faiss")
    from scholargrid.communities import find_areas, knn

    rng = np.random.default_rng(0)
    centres = rng.standard_normal((12, 32))
    truth = rng.integers(0, 12, 2400)
    x = centres[truth] + 0.7 * rng.standard_normal((2400, 32))
    x = (x / np.linalg.norm(x, axis=1, keepdims=True)).astype(np.float32)
    idx, sim = knn(x, 10)
    assert not (idx == np.arange(len(x))[:, None]).any() and (np.diff(sim, axis=1) <= 1e-5).all()
    labels, field_of, stats = find_areas(idx, sim, target=12, min_size=40, fields=4)
    from sklearn.metrics import adjusted_rand_score

    assert adjusted_rand_score(truth, labels) > 0.9 and stats["unassigned"] < 0.05
    assert set(field_of) == set(range(stats["areas"])) and 1 < stats["fields"] <= stats["areas"]
