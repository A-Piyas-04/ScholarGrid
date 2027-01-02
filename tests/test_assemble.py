import numpy as np
import pandas as pd

from scholargrid import assemble as asm
from scholargrid.links import PaperLinks


def _sid(i: int) -> str:
    return f"{i + 1:016x}" + "0" * 24


def _refs(monkeypatch, pairs):
    df = pd.DataFrame([{"arxiv_id": a, "ref_s2": _sid(w), "ref_arxiv": "", "ref_doi": "", "title": f"work {w}",
                        "year": 2020, "citations": w} for a, w in pairs])
    monkeypatch.setattr(asm, "iter_refs", lambda cfg, cols: iter([df.iloc[:4][cols], df.iloc[4:][cols]]))


def test_links_keep_direction_and_match_works(monkeypatch, tmp_path):
    ids = pd.Series(["a", "b", "c", "d"])
    s2 = pd.Series([_sid(0), _sid(1), _sid(2), None])
    # b and c cite a; a, b, c share outside works 50, 51; work 99 is cited once; "zz" is not in the collection
    _refs(monkeypatch, [("b", 0), ("c", 0), ("b", 0), ("a", 50), ("b", 50), ("c", 50), ("b", 51), ("c", 51), ("a", 99),
                        ("zz", 0), ("a", 0)])
    idx = np.array([[1, 2], [0, 2], [1, 0], [0, 1]])
    links = asm.build_links(None, ids, s2, idx, np.full((4, 2), 0.5))
    links.save(str(tmp_path))
    links = PaperLinks.load(str(tmp_path), 4)
    assert links.cites.row(1).tolist() == [0] and links.cites.row(0).tolist() == []       # no self-citation
    assert sorted(links.cited_by.row(0).tolist()) == [1, 2]
    titles = lambda i: sorted(links.works["title"].iloc[links.refs.row(i)])  # noqa: E731
    assert titles(1) == ["work 0", "work 50"]
    assert links.works.set_index("title")["row"].to_dict() == {"work 0": 0, "work 50": -1}
    assert links.works.set_index("title")["n_citing"]["work 50"] == 3
    assert dict(zip(links.shared.row(1).tolist(), links.shared.values(1).tolist()))[2] == 3.0
    assert links.similar.row(3).tolist() == [0, 1]


def test_no_citation_data_still_gives_similar_links(monkeypatch):
    monkeypatch.setattr(asm, "iter_refs", lambda cfg, cols: iter([]))
    links = asm.build_links(None, pd.Series(["a", "b"]), pd.Series([None, None]), np.array([[1], [0]]), np.ones((2, 1)))
    assert links.similar.nnz == 2 and not links.has_references()


def test_field_names_come_from_the_biggest_areas():
    clusters = {"0": {"label": "Robot & arm", "size": 9}, "1": {"label": "Grasping, hand", "size": 5},
                "2": {"label": "Proofs", "size": 3}}
    assert asm.name_fields(clusters, {"0": 0, "1": 0, "2": 1}) == {0: "Robot, Grasping", 1: "Proofs"}
