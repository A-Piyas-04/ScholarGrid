"""Missing bridges: semantically close groups (areas offline, sub-topics online) that rarely cite each other.

Expected cross-citations from g to h are proportional to h's share of the scope's grouped papers:
exp = refs_out[g] * |h| / N. ratio = (cross[g->h] + cross[h->g]) / (exp_gh + exp_hg). Groups need
reference coverage >= ``bridge_min_ref_coverage``; a pair is a candidate when ratio <= ``bridge_max_ratio``.
"""
from __future__ import annotations

from typing import Any, Dict, List

import numpy as np

from ...links import PaperLinks
from ..evidence import evidence_for, number_evidence
from ..model import GapCandidate

_MIN_EXPECTED = 2.0          # below this the ratio is noise


def detect_bridge(ctx: Any) -> List[GapCandidate]:
    g = ctx.cfg["gaps"]
    labels = ctx.sub_labels
    P = ctx.papers
    if labels is None or not len(P):
        return []
    links = ctx.links if ctx.links is not None else PaperLinks.from_legacy(P, [], {})
    rows_of = P["bidx"].to_numpy() if ctx.links is not None and "bidx" in P.columns else np.arange(len(P))
    if not links.cites.nnz:
        return []
    labels = np.asarray(labels)
    groups = [int(c) for c in np.unique(labels) if c >= 0]
    if len(groups) < 2:
        return []
    cents: Dict[int, np.ndarray] = {}
    for c in groups:
        v = ctx.vectors[labels == c].mean(axis=0)
        cents[c] = v / (np.linalg.norm(v) + 1e-9)
    pairs = [(a, b, float(cents[a] @ cents[b])) for i, a in enumerate(groups) for b in groups[i + 1:]]
    if not pairs:
        return []
    threshold = float(np.quantile([s for _, _, s in pairs], float(g["bridge_sim_quantile"])))
    n_grouped = int((labels >= 0).sum())
    size = {c: int((labels == c).sum()) for c in groups}
    has_refs = (links.refs.degree() > 0) if links.has_references() else (links.cites.degree() > 0)
    coverage = {c: float(has_refs[rows_of[labels == c]].mean()) for c in groups}
    group_at = np.full(links.n, -1, dtype=np.int64)
    group_at[rows_of] = labels
    src, dst, _ = links.cites.take(rows_of)
    a_of, b_of = labels[src], group_at[dst]
    ok = (a_of >= 0) & (b_of >= 0)
    a_of, b_of = a_of[ok], b_of[ok]
    refs_out = {c: int((a_of == c).sum()) for c in groups}
    pairs_seen, n_seen = np.unique(np.stack([a_of, b_of]), axis=1, return_counts=True)
    cross = {(int(x), int(y)): int(n) for (x, y), n in zip(pairs_seen.T, n_seen) if x != y}
    out: List[GapCandidate] = []
    min_cov = float(g["bridge_min_ref_coverage"])
    for a, b, sim in pairs:
        if sim < threshold or coverage[a] < min_cov or coverage[b] < min_cov:
            continue
        exp_ab = refs_out[a] * size[b] / n_grouped
        exp_ba = refs_out[b] * size[a] / n_grouped
        expected = exp_ab + exp_ba
        if expected < _MIN_EXPECTED:
            continue
        observed = cross.get((a, b), 0) + cross.get((b, a), 0)
        ratio = observed / expected
        if ratio > float(g["bridge_max_ratio"]):
            continue
        name_a = ctx.sub_names.get(a, f"Group {a}")
        name_b = ctx.sub_names.get(b, f"Group {b}")
        ev = []
        for side, c in (("side_a", a), ("side_b", b)):
            rows = np.where(labels == c)[0]
            central = rows[np.argsort(-(ctx.vectors[rows] @ cents[c]), kind="stable")[:2]]
            ev += [evidence_for(ctx, str(P.iloc[int(j)]["arxiv_id"]), side,
                                note=f"central paper of '{ctx.sub_names.get(c, c)}'") for j in central]
        out.append(GapCandidate(
            type="missing_bridge", scope=ctx.scope, key_terms={"area_a": name_a, "area_b": name_b},
            seed_statement=(f"{name_a} and {name_b} study closely related ideas (similarity {sim:.2f}) but cite "
                            f"each other {ratio:.0%} as often as expected."),
            evidence=number_evidence(ev),
            stats={"similarity": round(sim, 3), "ratio": round(ratio, 3), "observed": int(observed),
                   "expected": round(expected, 2), "coverage_a": round(coverage[a], 3),
                   "coverage_b": round(coverage[b], 3)},
            specificity=0.5, strength=float(max(0.0, 1 - ratio))))
    return out
