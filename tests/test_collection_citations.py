"""The offline collection and citation downloads: cleaning, merging and resuming, without the network."""
import json

import pandas as pd

from scholargrid import citations, collection


def test_citation_batch_is_parsed():
    ids = [f"2401.{i:05d}" for i in range(5)]

    def post(chunk):
        return [None if i == ids[1] else
                {"paperId": "s" + i, "externalIds": {"ArXiv": i}, "citationCount": 3, "influentialCitationCount": 1,
                 "venue": "ACL", "referenceCount": 2,
                 "references": [{"paperId": "x", "externalIds": {"ArXiv": "1706.03762"}, "title": "Attention",
                                 "year": 2017, "citationCount": 9}]} for i in chunk]

    papers, refs = citations.parse_batch(ids, post(ids))
    assert set(papers["arxiv_id"]) == set(ids)
    assert refs["ref_arxiv"].tolist() == ["1706.03762"] * 4
    assert int(papers.set_index("arxiv_id").loc[ids[1], "citations"] or 0) == 0


def test_snapshot_rows_are_filtered_and_merged(cfg, tmp_path):
    rec = {"id": "2401.00001", "title": "A  study of\n things", "abstract": "We study things in depth. " * 10,
           "authors_parsed": [["Doe", "J", ""]], "authors": "J Doe", "categories": "cs.LG stat.ML",
           "versions": [{"version": "v1", "created": "Mon, 1 Jan 2024 00:00:00 GMT"}], "update_date": "2024-01-02",
           "doi": None, "journal-ref": None, "license": None}
    path = tmp_path / "snap.json"
    path.write_text("\n".join(json.dumps(r) for r in (rec, {**rec, "id": "2401.00002", "categories": "math.CO"})),
                    encoding="utf-8")
    rows = collection._scan((str(path), 0, path.stat().st_size, "2023-01-01", "2024-12-31", None))
    df = collection.clean(cfg, rows, "2023-01-01", "2024-12-31")
    assert df["arxiv_id"].tolist() == ["2401.00001"] and df["title"][0] == "A study of things"
    a = pd.DataFrame({"arxiv_id": ["1", "2"], "last_updated": pd.to_datetime(["2024-01-01"] * 2), "title": ["a", "b"],
                      "date": pd.to_datetime(["2024-01-01"] * 2)})
    b = a.iloc[[1]].assign(title="b2", last_updated=pd.Timestamp("2024-02-01"))
    merged = collection.merge([a, b])
    assert len(merged) == 2 and merged.set_index("arxiv_id").loc["2", "title"] == "b2"
