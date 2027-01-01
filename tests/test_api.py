"""HTTP API (FastAPI) on the synthetic offline bundle: every resource end to end, jobs included."""
from __future__ import annotations

import time

import pytest
from conftest import make_config

fastapi = pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

from scholargrid.runner import run  # noqa: E402


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    from scholargrid.api.main import create_app
    from scholargrid.api.state import AppState
    from scholargrid.llm import reset_llm

    tmp = tmp_path_factory.mktemp("api")
    cfg = make_config(tmp)
    cfg.raw["validation"]["judgments_file"] = str(tmp / "judgments.json")
    run(cfg)
    reset_llm()
    st = AppState(cfg)
    st.load()
    assert st.bundle is not None, st.load_error
    app = create_app(st, load_on_start=False)
    with TestClient(app) as c:
        yield c


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    """Every endpoint, topic building and novelty check included, must work without leaving this computer."""
    import socket

    real = socket.socket.connect

    def connect(self, address):
        host = address[0] if isinstance(address, tuple) else ""
        assert host in ("127.0.0.1", "::1", "localhost", ""), f"the app tried to contact {host}"
        return real(self, address)

    monkeypatch.setattr(socket.socket, "connect", connect)


def wait_job(client, job, timeout=120):
    t0 = time.time()
    while job["status"] in ("queued", "running"):
        assert time.time() - t0 < timeout, job
        time.sleep(0.2)
        job = client.get(f"/api/jobs/{job['id']}").json()
    assert job["status"] == "done", job
    return job


def test_health_and_status(client):
    assert client.get("/api/health").json() == {"status": "ok"}
    s = client.get("/api/status").json()
    assert s["ready"] and s["release"]["n_papers"] > 100 and s["release"]["synthetic"]
    assert s["llm"]["provider"] == "fake" and s["persistence"]


def test_search_filters_and_sort(client):
    r = client.get("/api/search", params={"q": "neural networks", "live": "false"}).json()
    assert r["results"] and r["results"][0]["rank"] == 1
    assert all(h["in_collection"] for h in r["results"])
    assert r["areas"] and r["elapsed_ms"] >= 0
    cat = r["results"][0]["primary_category"]
    f = client.get("/api/search", params={"q": "neural networks", "live": "false", "categories": cat}).json()
    assert f["results"] and all(h["primary_category"] == cat for h in f["results"])
    n = client.get("/api/search", params={"q": "neural networks", "live": "false", "sort": "newest"}).json()
    dates = [h["date"] for h in n["results"]]
    assert dates == sorted(dates, reverse=True)
    assert client.get("/api/search", params={"q": ""}).status_code == 422
    assert client.get("/api/categories").json()


def test_paper_detail_similar_bibtex(client):
    hit = client.get("/api/search", params={"q": "learning", "live": "false"}).json()["results"][0]
    d = client.get("/api/papers/detail", params={"id": hit["paper_id"]}).json()
    assert d["title"] == hit["title"] and d["in_collection"] and d["links"]["abs"].startswith("https://arxiv.org/")
    sim = client.get("/api/papers/similar", params={"id": hit["paper_id"], "k": 5}).json()
    assert len(sim["results"]) == 5 and all(r["paper_id"] != hit["paper_id"] for r in sim["results"])
    bib = client.post("/api/papers/bibtex", json={"paper_ids": [hit["paper_id"]]}).json()
    assert bib["content"].startswith("@misc{")
    assert client.get("/api/papers/detail", params={"id": "nope-0000"}).status_code == 404


def test_topic_gaps_plan_project_flow(client):
    start = client.post("/api/topics", json={"query": "neural networks"}).json()
    key = start["key"]
    if not start["ready"]:
        wait_job(client, start["job"])
    ws = client.get(f"/api/topics/{key}").json()
    assert ws["query"] == "neural networks" and ws["subtopics"] and ws["papers"]
    assert any(s["parent"] is None for s in ws["subtopics"])
    again = client.post("/api/topics", json={"query": "neural  networks"}).json()
    assert again["ready"] and again["key"] == key
    assert any(t["key"] == key for t in client.get("/api/topics").json())

    g = client.post(f"/api/topics/{key}/gaps").json()
    if not g["ready"]:
        wait_job(client, g["job"])
    gaps = client.get(f"/api/topics/{key}/gaps").json()
    assert "cards" in gaps and "stats" in gaps
    cards = gaps["cards"] or gaps["area_cards"]

    proj = client.post("/api/projects", json={"title": "Thesis", "topic_query": "neural networks"}).json()
    pid = proj["id"]
    paper = ws["papers"][0]["paper_id"]
    assert client.post(f"/api/projects/{pid}/papers", json={"paper_id": paper}).json() == {"added": True}
    assert client.post(f"/api/projects/{pid}/papers", json={"paper_id": paper}).json() == {"added": False}
    assert client.patch(f"/api/projects/{pid}/papers", json={"paper_id": paper, "status": "reading",
                                                             "tags": ["core"], "note": "read §3"}).status_code == 200
    assert client.patch(f"/api/projects/{pid}/papers", json={"paper_id": paper, "status": "bogus"}).status_code == 400
    nid = client.post(f"/api/projects/{pid}/notes", json={"body": "first idea"}).json()["id"]
    client.patch(f"/api/projects/{pid}/notes/{nid}", json={"body": "better idea"})

    if cards:
        card = cards[0]
        assert client.post(f"/api/projects/{pid}/gaps", json={"card": card}).json()["added"]
        client.patch(f"/api/projects/{pid}/gaps/{card['id']}", json={"status": "shortlisted"})
        job = client.post("/api/plans", json={"card": card, "ws_key": key, "weeks": 8}).json()
        doc = wait_job(client, job)["result"]
        assert doc["gap_id"] == card["id"] and doc["plan"]["milestones"]
        for fmt in ("markdown", "json", "bibtex", "email"):
            out = client.post("/api/plans/export", json={"doc": doc, "format": fmt}).json()
            assert out["content"] and out["filename"]
        assert client.post(f"/api/projects/{pid}/plans", json={"doc": doc}).json()["id"] > 0

    detail = client.get(f"/api/projects/{pid}").json()
    assert detail["papers"][0]["status"] == "reading" and detail["papers"][0]["tags"] == ["core"]
    assert detail["notes"][0]["body"] == "better idea"
    assert any(p["id"] == pid for p in client.get("/api/projects").json())
    exported = client.get(f"/api/projects/{pid}/export").json()
    imported = client.post("/api/projects/import", json={"data": exported}).json()
    assert imported["counts"]["papers"] == 1 and imported["id"] != pid
    assert client.get(f"/api/projects/{pid}/bibtex").json()["content"].startswith("@misc{")
    client.delete(f"/api/projects/{pid}/papers", params={"paper_id": paper})
    assert client.get(f"/api/projects/{pid}").json()["counts"]["papers"] == 0
    assert client.delete(f"/api/projects/{imported['id']}").json() == {"ok": True}
    assert client.get(f"/api/projects/{imported['id']}").status_code == 404


def test_missing_topic_is_404(client):
    assert client.get("/api/topics/doesnotexist").status_code == 404
    assert client.post("/api/topics/doesnotexist/gaps").status_code == 404


def test_areas_trends_map(client):
    areas = client.get("/api/areas").json()
    assert areas and all(a["name"] and a["color"].startswith("#") for a in areas)
    a = client.get(f"/api/areas/{areas[0]['id']}").json()
    assert a["id"] == areas[0]["id"] and a["monthly"] and a["windows"] and a["newest"]
    pp = client.get(f"/api/areas/{areas[0]['id']}/papers", params={"sort": "newest", "limit": 5}).json()
    assert pp["total"] == areas[0]["size"] and len(pp["results"]) == 5
    assert client.get("/api/areas/99999").status_code == 404
    t = client.get("/api/trends").json()
    assert t["areas"] and t["corpus_monthly"] and t["quadrants"]


def _check_links(body):
    n = len(body["papers"])
    for layer in ("cites", "shared", "similar"):
        assert all(0 <= a < n and 0 <= b < n and a != b for a, b, _ in body["links"][layer]), layer


def test_area_links_count_pairs_once():
    from types import SimpleNamespace

    import numpy as np

    from scholargrid.api.routers.maps import _area_links
    from scholargrid.links import PaperLinks, csr_from_pairs

    links = PaperLinks.empty(6)
    links.cites = csr_from_pairs(np.array([0, 1, 2, 4, 5]), np.array([2, 2, 0, 0, 1]), 6)
    labels = np.array([0, 0, 7, 7, 9, -1])                  # the unassigned paper 5 must not count
    rows = _area_links(SimpleNamespace(links=links), "cites", labels, np.array([0, 7, 9]))
    assert {(a, b) for a, b, _ in rows} == {(0, 7), (0, 9)} and rows[0] == [0, 7, 1.0]


def test_map_levels(client):
    m = client.get("/api/map").json()
    assert m["areas"] and m["n_papers"] > 0
    ids = {a["id"] for a in m["areas"]}
    assert all({a, b} <= ids and 0 < w <= 1 for rows in m["area_links"].values() for a, b, w in rows)
    area = client.get(f"/api/map/area/{m['areas'][0]['id']}").json()
    assert area["total"] == m["areas"][0]["size"] and area["links"]["similar"]
    _check_links(area)
    assert client.get("/api/map/area/99999").status_code == 404
    assert client.get("/api/map/area/-1").status_code == 404
    hits = client.get("/api/map/search", params={"q": "learning", "k": 10}).json()
    assert hits and hits[0]["id"]
    one = client.get("/api/map/paper", params={"id": hits[0]["id"], "k": 6}).json()
    assert one["papers"][0]["id"] == hits[0]["id"] and one["relations"]["similar"]
    assert all(pos > 0 for rel in one["relations"].values() for pos, _ in rel)
    _check_links(one)
    assert client.get("/api/map/paper", params={"id": "9999.99999"}).status_code == 404


def test_topic_map_and_roadmap(client):
    body = client.post("/api/topics", json={"query": "language models"}).json()
    if not body["ready"]:
        wait_job(client, body["job"])
    key = body["key"]
    ws = client.get(f"/api/topics/{key}").json()
    tm = client.get(f"/api/map/topic/{key}").json()
    assert len(tm["papers"]) == len(ws["papers"]) and {p["g"] for p in tm["papers"]} == {g["id"] for g in tm["groups"]}
    _check_links(tm)
    road = client.get(f"/api/topics/{key}/roadmap").json()
    kinds = [s["kind"] for s in road["stages"]]
    assert kinds[-1] == "problems" and road["order_basis"] in ("citations", "dates")
    top = {s["id"] for s in ws["subtopics"] if s["parent"] is None}
    assert {s["subtopic"] for s in road["stages"] if s["kind"] == "subtopic"} == top
    listed = [p["paper_id"] for s in road["stages"] for p in s["papers"]]
    assert listed and len(listed) == len(set(listed))      # every paper appears once


def test_browse_ready_made_gaps(client):
    d = client.get("/api/gaps", params={"limit": 5}).json()
    assert d["total"] == d["total_all"] > 0 and len(d["items"]) <= 5
    scores = [i["card"]["scores"]["total"] for i in d["items"]]
    assert scores == sorted(scores, reverse=True)
    first = d["items"][0]
    one = client.get(f"/api/gaps/card/{first['card']['id']}").json()
    assert one["card"]["id"] == first["card"]["id"] and one["area_name"]
    same = client.get("/api/gaps", params={"area": first["area_id"], "type": first["card"]["type"]}).json()
    assert 0 < same["total"] <= d["total"] and all(i["area_id"] == first["area_id"] for i in same["items"])
    assert client.get("/api/gaps", params={"q": "zzzz nothing"}).json()["items"] == []
    assert client.get("/api/gaps/card/nope").status_code == 404


def test_methodology_releases_settings(client):
    m = client.get("/api/methodology").json()
    assert m["release"]["n_papers"] > 0 and "coverage" in m
    rel = client.get("/api/releases").json()
    assert rel and any(r["serving"] for r in rel)
    s = client.get("/api/settings").json()
    assert s["llm"]["provider"] == "fake" and any(t["task"] == "brief" for t in s["tasks"])
    assert client.post("/api/settings/byok", json={"key": "x" * 20}).status_code == 409
    assert client.post("/api/releases/nope/activate").status_code == 404


def test_judgments_roundtrip(client):
    qs = client.get("/api/judgments/queries").json()
    assert qs
    q = qs[0]["query"]
    pool = client.get("/api/judgments/pool", params={"query": q}).json()
    assert pool["candidates"] and all(c["grade"] is None for c in pool["candidates"])
    pid = pool["candidates"][0]["paper_id"]
    assert client.post("/api/judgments", json={"query": q, "paper_id": pid, "grade": 2}).json()["judged_for_query"] == 1
    again = client.get("/api/judgments/pool", params={"query": q}).json()
    assert next(c for c in again["candidates"] if c["paper_id"] == pid)["grade"] == 2
    assert client.post("/api/judgments", json={"query": q, "paper_id": pid, "grade": None}).json()["total"] == 0
    assert client.post("/api/judgments", json={"query": q, "paper_id": pid, "grade": 5}).status_code == 422


def test_assistant_brief_is_cited_and_verified(client):
    start = client.post("/api/assistant/brief", json={"question": "how do neural networks learn representations",
                                                      "use_live": False}).json()
    if start["ready"]:
        brief = client.get(f"/api/assistant/brief/{start['key']}").json()
    else:
        brief = wait_job(client, start["job"])["result"]["brief"]
    ids = {e["eid"] for e in brief["evidence"]}
    assert brief["evidence"] and brief["mode"] == "llm"
    cites = [c for s in brief["sections"] for p in s["points"] for c in p["cites"]]
    assert cites and set(cites) <= ids                       # the fake's P999 citation was removed
    assert any("removed" in u for u in brief["uncertainty"])
    assert any(t["tool"] == "search_collection" for t in brief["trace"])
    assert brief["markdown"].startswith("# ")
    assert client.get(f"/api/assistant/brief/{brief['key']}").status_code == 200


def test_atlas_colours_keep_neighbours_distinguishable(client):
    from scholargrid.api import serialize as ser

    b = client.app.state.sg.bundle
    b.__dict__.pop("_sg_area_colors", None)
    colors = ser.area_colors(b.clusters_meta, b)
    assert set(colors) == {int(c) for c in b.clusters_meta}
    assert set(colors.values()) <= set(ser.ATLAS)
    idx = {c: i for i, c in enumerate(ser.ATLAS)}
    clashes = [(cid, n) for cid, nbrs in b._sg_area_neighbors.items() for n in nbrs
               if idx[colors[n]] in ser._clashes(idx[colors[cid]])]
    assert not clashes, clashes
    areas = client.get("/api/areas").json()
    assert all(a["color"] in ser.ATLAS for a in areas)
