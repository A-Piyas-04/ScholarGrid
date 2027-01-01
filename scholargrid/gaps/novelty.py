"""Novelty check: does recent work in the collection already address the gap?

"novel" means "no match among what was checked"; the card always says how many papers were checked and
how recent the newest of them is.
Without an LLM the verdict is heuristic and never "addresses".
"""
from __future__ import annotations

import time
from typing import Any, Dict, List, Literal, Tuple

import numpy as np
import pandas as pd

from ..config import Config
from ..utils import l2_normalize, similarities
from . import prompts as _prompts  # noqa: F401  (registers judge_addressed)
from .model import GapCard, NoveltyCheck, NoveltyHit

HEURISTIC_PARTIAL_SIM = 0.85


def _collection_candidates(card: GapCard, ctx: Any, vec: np.ndarray, cfg: Config) -> Tuple[List[Dict], int]:
    """The most similar recent papers, and how many recent papers they were chosen from."""
    g = cfg["gaps"]
    allp = ctx.all_papers
    if ctx.all_vectors is None or not len(allp):
        return [], 0
    since = ctx.ref_date - pd.DateOffset(months=int(g["novelty_recent_months"]))
    recent = (allp["date"] >= since).to_numpy()
    n_recent = int(recent.sum())
    if not n_recent:
        return [], 0
    sims = np.where(recent, similarities(ctx.all_vectors, vec), -np.inf)
    exclude = {e.paper_id for e in card.evidence}
    want = int(g["novelty_collection_top"])
    k = min(n_recent, want + len(exclude))
    top = np.argpartition(-sims, k - 1)[:k]
    out: List[Dict] = []
    for i in top[np.argsort(-sims[top], kind="stable")]:
        r = allp.iloc[int(i)]
        aid = str(r["arxiv_id"])
        if aid in exclude or len(out) >= want:
            continue
        out.append({"paper_id": aid, "title": str(r["title"]), "abstract": str(r.get("abstract", "") or ""),
                    "url": f"https://arxiv.org/abs/{aid}", "date": pd.Timestamp(r["date"]).strftime("%Y-%m-%d"),
                    "score": float(sims[int(i)])})
    return out, n_recent


def _judge(card: GapCard, cands: List[Dict], llm: Any) -> Tuple[List[NoveltyHit], str]:
    from ..extract.verify import locate
    from ..llm import LLMError
    from .prompts import AddressedJudgement

    def heuristic(c: Dict) -> NoveltyHit:
        verdict: Literal["partially", "unrelated"] = "partially" if c["score"] >= HEURISTIC_PARTIAL_SIM else "unrelated"
        return NoveltyHit(paper_id=c["paper_id"], title=c["title"], url=c["url"], date=c["date"], verdict=verdict,
                          reason=f"similarity {c['score']:.2f} (no AI judgment)", score=round(c["score"], 3))

    if llm is None or not llm.available() or not cands:
        return [heuristic(c) for c in cands], "heuristic"
    items = [(f"{card.id}|{c['paper_id']}", {"statement": card.statement, "title": c["title"],
                                             "abstract": c["abstract"][:2500]}) for c in cands]
    try:
        results = llm.structured_many("judge", "judge_addressed", AddressedJudgement, items)
    except LLMError:
        return [heuristic(c) for c in cands], "heuristic"
    hits: List[NoveltyHit] = []
    any_llm = False
    for (iid, _), c in zip(items, cands):
        res = results.get(iid)
        if isinstance(res, LLMError) or res is None:
            hits.append(heuristic(c))
            continue
        any_llm = True
        quote = res.value.quote
        if quote:
            found = locate(quote, c["abstract"], 90)
            quote = found[0] if found else ""
        hits.append(NoveltyHit(paper_id=c["paper_id"], title=c["title"], url=c["url"], date=c["date"],
                               verdict=res.value.verdict, reason=res.value.reason, quote=quote,
                               score=round(c["score"], 3)))
    return hits, "llm" if any_llm else "heuristic"


def novelty_check(card: GapCard, ctx: Any, embedder: Any, llm: Any, cfg: Config) -> NoveltyCheck:
    if embedder is None:
        return NoveltyCheck(status="not_checked", scope="none", method="none")
    vec = l2_normalize(np.asarray(embedder.transform([card.statement]), dtype=np.float32))[0]
    cands, n_checked = _collection_candidates(card, ctx, vec, cfg)
    hits, method = _judge(card, cands[: int(cfg["gaps"]["novelty_top_judge"])], llm)
    verdicts = {h.verdict for h in hits}
    status = ("already_addressed" if "addresses" in verdicts else
              "partially_explored" if "partially" in verdicts else "novel")
    return NoveltyCheck(status=status, scope="collection", checked_at=time.time(),  # type: ignore[arg-type]
                        n_candidates=len(cands), n_checked=n_checked, checked_until=f"{ctx.ref_date:%Y-%m-%d}",
                        hits=hits, method=method)  # type: ignore[arg-type]
