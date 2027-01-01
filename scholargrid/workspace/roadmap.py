"""A learning roadmap for a topic: what to know first, foundations, sub-topics in a sensible order, the frontier
and what is still open. Derived from a finished workspace, with no model calls, so it is instant.

Sub-topics are ordered by the direction of citations between them: a sub-topic that others cite more than it
cites them comes first. Where the topic has too few citations between sub-topics, older work comes first instead
and ``order_basis`` says so.
"""
from __future__ import annotations

from typing import Any, Dict, List, Tuple

import numpy as np

from .model import Subtopic, TopicWorkspace, WsPaper

PAPERS_PER_SUBTOPIC = 4
MIN_LINKS = 10                     # citations between different sub-topics needed to trust their direction
_SMOOTH = 5.0                      # a pair with two citations should not outweigh one with forty


def _year(date: str) -> int:
    return int(date[:4]) if date[:4].isdigit() else 0


def _row(p: WsPaper, reason: str) -> Dict[str, Any]:
    return {"step": "subtopic", "paper_id": p.paper_id, "title": p.title, "year": _year(p.date) or None, "url": p.url,
            "cited_by_count": int(p.cited_by_count or 0), "reason": reason, "in_corpus": p.bundle_index is not None}


def _plural(n: int, noun: str) -> str:
    return f"{n:,} {noun}{'' if n == 1 else 's'}"


def _citations(ws: TopicWorkspace, bundle: Any) -> List[Tuple[WsPaper, WsPaper]]:
    """(citing, cited) pairs between the topic's own papers."""
    links = getattr(bundle, "links", None)
    papers = [p for p in ws.papers if p.bundle_index is not None]
    if links is None or not papers:
        return []
    return [(papers[int(a)], papers[int(b)])
            for a, b, _ in links.among([int(p.bundle_index or 0) for p in papers], ("cites",))["cites"]]


def order_subtopics(subs: List[Subtopic], ws: TopicWorkspace, pairs: List[Tuple[WsPaper, WsPaper]]
                    ) -> Tuple[List[Subtopic], np.ndarray, str]:
    """(sub-topics in learning order, flow[i, j] = citations from i's papers to j's in the input order, basis)."""
    at = {s.id: i for i, s in enumerate(subs)}
    flow = np.zeros((len(subs), len(subs)), dtype=int)
    for a, b in pairs:
        i, j = at.get(a.subtopic), at.get(b.subtopic)
        if i is not None and j is not None and i != j:
            flow[i, j] += 1
    age = np.array([np.median([_year(p.date) + int(p.date[5:7] or 0) / 12 if len(p.date) >= 7 else _year(p.date)
                               for p in ws.papers_in(s.id)] or [0]) for s in subs])
    if flow.sum() >= MIN_LINKS:
        lead = ((flow.T - flow) / (flow + flow.T + _SMOOTH)).sum(axis=1)
        order, basis = np.lexsort((age, -np.round(lead, 3))), "citations"
    else:
        order, basis = np.lexsort((np.array([-s.size for s in subs]), age)), "dates"
    return [subs[int(i)] for i in order], flow[np.ix_(order, order)], basis


def _pick(s: Subtopic, ws: TopicWorkspace, used: set, cited: Dict[str, int]) -> List[Dict[str, Any]]:
    """Up to four papers: what the topic builds on most, then the most typical, oldest first."""
    from ..foundations.surveys import is_survey

    members = {p.paper_id: p for p in ws.papers_in(s.id) if p.paper_id not in used}
    picks: Dict[str, str] = {}
    surveys = sorted((p for p in members.values() if is_survey(p.title, p.abstract)),
                     key=lambda p: -(p.cited_by_count or 0))
    for p in surveys[:1]:
        picks[p.paper_id] = "A survey of this part of the topic."
    for pid in sorted(members, key=lambda q: -cited.get(q, 0))[:2]:
        if cited.get(pid, 0) >= 2:
            picks.setdefault(pid, f"Cited by {_plural(cited[pid], 'other paper')} in this topic.")
    for pid in s.representative:
        if len(picks) >= PAPERS_PER_SUBTOPIC:
            break
        if pid in members:
            picks.setdefault(pid, "One of the most typical papers of this sub-topic.")
    used.update(picks)
    return [_row(members[pid], why) for pid, why in sorted(picks.items(), key=lambda kv: members[kv[0]].date)]


def build_roadmap(ws: TopicWorkspace, bundle: Any) -> Dict[str, Any]:
    path = [{k: v for k, v in it.items() if k not in ("abstract", "bundle_index")} for it in ws.reading_path or []]
    by_step: Dict[str, List[Dict[str, Any]]] = {}
    for it in path:
        by_step.setdefault(str(it["step"]), []).append(it)
    used = {str(it["paper_id"]) for it in path}
    pairs = _citations(ws, bundle)
    cited: Dict[str, int] = {}
    for _, b in pairs:
        cited[b.paper_id] = cited.get(b.paper_id, 0) + 1

    stages: List[Dict[str, Any]] = []

    def stage(sid: str, kind: str, title: str, purpose: str, **extra: Any) -> None:
        stages.append({"id": sid, "kind": kind, "title": title, "purpose": purpose, **extra})

    needs = [str(x) for x in (ws.overview or {}).get("prerequisites") or []]
    surveys = by_step.get("survey", [])
    if needs or surveys:
        stage("prepare", "prepare", "Get your bearings",
              "Know these ideas and read an overview before the details.", topics=needs, papers=surveys)
    if by_step.get("foundation"):
        stage("foundations", "foundations", "Read the foundations",
              "Work that many papers here build on, oldest first.", papers=by_step["foundation"])

    subs, flow, basis = order_subtopics(ws.top_level(), ws, pairs)
    for n, s in enumerate(subs):
        earlier = sorted(((int(flow[n, j]), subs[j]) for j in range(n)), key=lambda t: -t[0])
        stage(f"subtopic-{s.id}", "subtopic", s.name, s.summary, subtopic=s.id, n_papers=s.size,
              entry=s.beginner_entry, concepts=s.key_concepts, n_open_problems=s.n_open_problems,
              topics=[c.name for c in ws.children(s.id)],
              builds_on=[{"id": e.id, "name": e.name, "n": k} for k, e in earlier[:2] if k >= 3],
              papers=_pick(s, ws, used, cited))
    newest = by_step.get("recent", []) + by_step.get("frontier", [])
    if newest:
        stage("frontier", "frontier", "Catch up with the frontier",
              "The most-cited recent papers, then the newest ones at the centre of the topic.", papers=newest)
    n_open = sum(s.n_open_problems for s in subs)
    stage("problems", "problems", "Find what is still open",
          (f"Authors of these papers state {_plural(n_open, 'open problem')}. " if n_open else "")
          + "See which ones have enough evidence to work on.", n_open_problems=n_open,
          topics=[s.name for s in sorted(subs, key=lambda s: -s.n_open_problems) if s.n_open_problems][:4])
    return {"key": ws.key, "query": ws.query, "order_basis": basis, "n_citations": len(pairs), "stages": stages}
