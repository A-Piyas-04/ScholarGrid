"""Roadmap order: what others cite comes first; without citations, older work comes first."""
from __future__ import annotations

from types import SimpleNamespace

import numpy as np

from scholargrid.links import PaperLinks, csr_from_pairs
from scholargrid.workspace.model import Subtopic, TopicWorkspace, WsPaper
from scholargrid.workspace.roadmap import build_roadmap


def _ws(n_each: int = 6) -> TopicWorkspace:
    papers, subs = [], []
    for g, year in enumerate((2025, 2024, 2023)):
        ids = [f"{year}.{k:05d}" for k in range(n_each)]
        papers += [WsPaper(i, f"Paper {i}", "", f"{year}-0{k % 9 + 1}-01", 0, "", len(papers) + k, False, None, g)
                   for k, i in enumerate(ids)]
        subs.append(Subtopic(id=g, parent=None, keyword_label=f"g{g}", name=f"g{g}", size=n_each, representative=ids[:4]))
    return TopicWorkspace("k", "q", "v", 0.0, papers, subs)


def _order(road):
    return [s["subtopic"] for s in road["stages"] if s["kind"] == "subtopic"]


def test_order_follows_citations():
    ws, n = _ws(), 18
    # Group 0 (the newest) is cited by both others, and group 1 by group 2.
    src = np.array([6 + k for k in range(6)] + [12 + k for k in range(6)] + [12, 13, 14, 15])
    dst = np.array([0, 0, 0, 1, 1, 2] * 2 + [6, 6, 7, 7])
    links = PaperLinks.empty(n)
    links.cites = csr_from_pairs(src, dst, n)
    road = build_roadmap(ws, SimpleNamespace(links=links))
    assert road["order_basis"] == "citations" and _order(road) == [0, 1, 2]
    last = next(s for s in road["stages"] if s["subtopic"] == 2)
    assert {b["id"]: b["n"] for b in last["builds_on"]} == {0: 6, 1: 4}
    first = next(s for s in road["stages"] if s["subtopic"] == 0)
    assert any("Cited by 6 other papers" in p["reason"] for p in first["papers"])


def test_order_falls_back_to_dates():
    road = build_roadmap(_ws(), SimpleNamespace(links=PaperLinks.empty(18)))
    assert road["order_basis"] == "dates" and _order(road) == [2, 1, 0]
