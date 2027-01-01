"use client";

import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { ArrowLeft, ChevronRight, Minus, Plus, Scan, Search, X } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { EgoRoot, Hover, Level, ZoomCmd } from "@/components/map/AtlasMap";
import { layoutAreaPapers, layoutAreas, layoutEgo, truncate } from "@/components/map/layout";
import type { Paper, Payload } from "@/components/map/types";
import { SavePaperButton } from "@/components/paper";
import { Button, Callout, Input, Skeleton, Spinner } from "@/components/ui";
import { api } from "@/lib/api";
import { fmtDate, fmtInt, paperHref, shortAuthors } from "@/lib/format";
import type { AreaSummary, MapHighlight, PaperDetail, SimilarResult } from "@/lib/types";

const AtlasMap = dynamic(() => import("@/components/map/AtlasMap"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center gap-2 text-muted">
      <Spinner /> Drawing the map…
    </div>
  ),
});

const OUTSIDE = "#8a97a3";

const HINT: Record<Level["kind"], string> = {
  areas: "Each bubble is a research area, sized by its papers. Hover to see related areas; select one to open it.",
  area: "Each dot is a paper; bigger dots have more citations. Select a paper to see the papers closest to it.",
  paper: "The selected paper is in the centre. Closer papers are more similar; open circles were found online.",
};

function Row({ active, onEnter, onLeave, onClick, children }: {
  active?: boolean;
  onEnter?: () => void;
  onLeave?: () => void;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <li>
      <button
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        onFocus={onEnter}
        onBlur={onLeave}
        onClick={onClick}
        className={clsx("w-full rounded-[8px] px-2.5 py-2 text-left transition-colors", active ? "bg-pen-soft" : "hover:bg-surface-2")}
      >
        {children}
      </button>
    </li>
  );
}

export default function MapPage() {
  const payload = useQuery({ queryKey: ["map"], queryFn: () => api.get<Payload>("/map"), staleTime: Infinity });
  const areasQ = useQuery({ queryKey: ["areas"], queryFn: () => api.get<AreaSummary[]>("/areas"), staleTime: 10 * 60_000 });
  const [level, setLevel] = useState<Level>({ kind: "areas" });
  const history = useRef<Level[]>([]);
  const [hover, setHover] = useState<Hover>(null);
  const [zoomCmd, setZoomCmd] = useState<ZoomCmd | null>(null);
  const [text, setText] = useState("");
  const [hl, setHl] = useState<MapHighlight | null>(null);
  const [searching, setSearching] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<"explore" | "results">("explore");
  const [areaFilter, setAreaFilter] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const reduced = useMemo(() => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches, []);

  const data = payload.data ?? null;
  const allPapers = useMemo<Paper[]>(
    () => (data ? [...data.papers, ...((hl?.extra ?? []) as Paper[])] : []),
    [data, hl],
  );
  const areaById = useMemo(() => new Map((data?.areas ?? []).map((a) => [a.id, a])), [data]);
  const growth = useMemo(() => new Map((areasQ.data ?? []).map((a) => [a.id, a])), [areasQ.data]);
  const bubbles = useMemo(() => (data ? layoutAreas(data.areas) : []), [data]);

  // ---- search -----------------------------------------------------------------------------------
  const searchIds = useMemo(() => (hl ? new Set(hl.items.map(([i]) => allPapers[i]?.id).filter(Boolean) as string[]) : null), [hl, allPapers]);
  const searchCounts = useMemo(() => {
    if (!hl) return null;
    const m = new Map<number, number>();
    for (const [i] of hl.items) {
      const p = allPapers[i];
      if (p && p.c >= 0) m.set(p.c, (m.get(p.c) ?? 0) + 1);
    }
    return m;
  }, [hl, allPapers]);
  const results = useMemo(() => (hl ? hl.items.map(([i]) => allPapers[i]).filter(Boolean) : []), [hl, allPapers]);

  // ---- level 2: one area ------------------------------------------------------------------------
  const areaId = level.kind === "area" ? level.id : null;
  const area = areaId !== null ? areaById.get(areaId) : null;
  const dots = useMemo(() => {
    if (!data || areaId === null) return [];
    const members = allPapers.filter((p) => p.c === areaId);
    const top = new Set([...members].sort((a, b) => b.ci - a.ci).slice(0, data.maxAreaPapers).map((p) => p.id));
    for (const p of members) if (searchIds?.has(p.id)) top.add(p.id);     // matches always appear
    return layoutAreaPapers(members.filter((p) => top.has(p.id)), area?.color ?? OUTSIDE, members.length);
  }, [data, areaId, allPapers, area, searchIds]);
  const relatedAreas = useMemo(() => {
    if (!data || areaId === null) return [];
    return data.areaEdges
      .filter(([a, b]) => a === areaId || b === areaId)
      .sort((x, y) => y[2] - x[2])
      .slice(0, 6)
      .map(([a, b]) => areaById.get(a === areaId ? b : a))
      .filter(Boolean) as NonNullable<ReturnType<typeof areaById.get>>[];
  }, [data, areaId, areaById]);

  // ---- level 3: one paper -----------------------------------------------------------------------
  const paperId = level.kind === "paper" ? level.id : null;
  const similar = useQuery({
    queryKey: ["similar", paperId, 14],
    queryFn: () => api.get<SimilarResult>("/papers/similar", { id: paperId!, k: 14 }),
    enabled: !!paperId,
    staleTime: 10 * 60_000,
  });
  const detail = useQuery({
    queryKey: ["paper", paperId],
    queryFn: () => api.get<PaperDetail>("/papers/detail", { id: paperId! }),
    enabled: !!paperId,
  });
  const ego = useMemo(() => {
    if (!similar.data) return [];
    return layoutEgo(similar.data.results.map((r) => ({
      id: r.paper_id, title: r.title, sim: r.sim ?? r.score, ci: r.cited_by_count, year: r.date.slice(0, 4),
      color: r.area_id != null && r.area_id >= 0 ? areaById.get(r.area_id)?.color ?? OUTSIDE : OUTSIDE,
      inCollection: r.in_collection,
    })));
  }, [similar.data, areaById]);
  const egoRoot = useMemo<EgoRoot | null>(() => {
    if (!paperId) return null;
    const d = detail.data;
    const p = allPapers.find((x) => x.id === paperId);
    const title = d?.title ?? p?.t ?? similar.data?.title ?? "";
    if (!title) return null;
    const c = d?.area?.id ?? p?.c;
    return { id: paperId, title, ci: d?.cited_by_count ?? p?.ci ?? 0, year: (d?.date ?? p?.d ?? "").slice(0, 4),
             color: c != null && c >= 0 ? areaById.get(c)?.color ?? OUTSIDE : OUTSIDE };
  }, [paperId, detail.data, allPapers, similar.data, areaById]);

  // ---- navigation -------------------------------------------------------------------------------
  const go = (next: Level) => {
    history.current.push(level);
    setHover(null);
    setLevel(next);
  };
  const back = () => {
    const prev = history.current.pop();
    setHover(null);
    setLevel(prev ?? { kind: "areas" });
  };
  const home = () => {
    history.current = [];
    setHover(null);
    setLevel({ kind: "areas" });
  };
  const openArea = (id: number) => go({ kind: "area", id });
  const openPaper = (id: string) => {
    setTab("explore");
    go({ kind: "paper", id });
  };

  const runSearch = async () => {
    if (!text.trim()) return;
    setSearching(true);
    setErr(null);
    try {
      const res = await api.get<MapHighlight>("/map/search", { q: text.trim(), k: 60 });
      setHl(res);
      setTab("results");
      if (level.kind === "paper") home();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSearching(false);
    }
  };
  const clearSearch = () => {
    setHl(null);
    setText("");
    setTab("explore");
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) {
        if (e.key === "Escape") el.blur();
        return;
      }
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "Escape" && level.kind !== "areas") back();
      else if (e.key === "+" || e.key === "=") setZoomCmd({ kind: "in", n: Date.now() });
      else if (e.key === "-") setZoomCmd({ kind: "out", n: Date.now() });
      else if (e.key.toLowerCase() === "f") setZoomCmd({ kind: "fit", n: Date.now() });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Breadcrumb: All areas / area / paper
  const paperArea = detail.data?.area ?? null;
  const crumbArea = level.kind === "area" ? area : level.kind === "paper" && paperArea ? areaById.get(paperArea.id) : null;
  const areas = (data?.areas ?? []).filter((a) => (a.rc ?? 0) > 0 && (!areaFilter || a.name.toLowerCase().includes(areaFilter.toLowerCase())));
  const topPapers = useMemo(() => [...dots].sort((a, b) => b.ci - a.ci).slice(0, 30), [dots]);

  return (
    <div className="flex h-[calc(100vh-4rem)] flex-col">
      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2.5 md:px-6">
        <h1 className="serif text-[1.375rem] text-ink">Research map</h1>
        <nav aria-label="Where you are" className="flex min-w-0 flex-1 items-center gap-1 text-[0.9375rem]">
          {level.kind !== "areas" ? (
            <button onClick={back} className="mr-1 inline-flex size-8 items-center justify-center rounded-[7px] text-ink-2 hover:bg-surface-2" aria-label="Back (Esc)" title="Back (Esc)">
              <ArrowLeft className="size-4" />
            </button>
          ) : null}
          <button onClick={home} className={clsx("whitespace-nowrap font-semibold", level.kind === "areas" ? "text-ink" : "text-pen hover:underline")}>
            All areas
          </button>
          {crumbArea ? (
            <>
              <ChevronRight className="size-4 shrink-0 text-faint" aria-hidden />
              <button
                onClick={() => (level.kind === "area" ? undefined : go({ kind: "area", id: crumbArea.id }))}
                className={clsx("min-w-0 truncate font-semibold", level.kind === "area" ? "text-ink" : "text-pen hover:underline")}
              >
                {crumbArea.name}
              </button>
            </>
          ) : null}
          {level.kind === "paper" && egoRoot ? (
            <>
              <ChevronRight className="size-4 shrink-0 text-faint" aria-hidden />
              <span className="min-w-0 truncate font-semibold text-ink">{truncate(egoRoot.title, 60)}</span>
            </>
          ) : null}
        </nav>
        <form className="flex w-full gap-2 sm:w-auto sm:min-w-[19rem]" onSubmit={(e) => { e.preventDefault(); runSearch(); }}>
          <label htmlFor="mq" className="sr-only">Find papers on the map</label>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
            <Input ref={searchRef} id="mq" value={text} onChange={(e) => setText(e.target.value)} placeholder="Find papers on the map" className="h-9 pl-9" />
          </div>
          <Button type="submit" size="sm" className="h-9" loading={searching}>Find</Button>
        </form>
        <div className="flex items-center">
          <button className="inline-flex size-8 items-center justify-center rounded-[7px] text-ink-2 hover:bg-surface-2" onClick={() => setZoomCmd({ kind: "out", n: Date.now() })} aria-label="Zoom out (−)" title="Zoom out (−)"><Minus className="size-4" /></button>
          <button className="inline-flex size-8 items-center justify-center rounded-[7px] text-ink-2 hover:bg-surface-2" onClick={() => setZoomCmd({ kind: "in", n: Date.now() })} aria-label="Zoom in (+)" title="Zoom in (+)"><Plus className="size-4" /></button>
          <button className="inline-flex size-8 items-center justify-center rounded-[7px] text-ink-2 hover:bg-surface-2" onClick={() => setZoomCmd({ kind: "fit", n: Date.now() })} aria-label="Fit to screen (F)" title="Fit to screen (F)"><Scan className="size-4" /></button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(360px,62vh)_auto] md:grid-cols-[1fr_24rem] md:grid-rows-1">
        {/* map */}
        <div className="relative min-h-0">
          {payload.isError ? (
            <div className="p-6"><Callout tone="error" title="The map couldn't load">{(payload.error as Error).message}</Callout></div>
          ) : !data ? (
            <div className="flex h-full items-center justify-center gap-2 text-muted"><Spinner /> Loading the papers for the map…</div>
          ) : (
            <AtlasMap
              data={data}
              level={level}
              bubbles={bubbles}
              dots={dots}
              ego={ego}
              egoRoot={egoRoot}
              searchCounts={searchCounts}
              searchIds={searchIds}
              hover={hover}
              onHover={setHover}
              onOpenArea={openArea}
              onOpenPaper={openPaper}
              zoomCmd={zoomCmd}
              reducedMotion={reduced}
            />
          )}
          {level.kind === "paper" && similar.isLoading ? (
            <div className="absolute inset-0 flex items-center justify-center gap-2 text-muted"><Spinner /> Finding the closest papers…</div>
          ) : null}
          {err ? <Callout tone="error" className="absolute left-3 right-3 top-3">{err}</Callout> : null}
        </div>

        {/* panel */}
        <aside className="flex min-h-0 flex-col border-t border-line bg-surface md:border-l md:border-t-0">
          {hl ? (
            <div role="tablist" aria-label="Panel" className="flex items-center gap-1 border-b border-line px-3 pt-2">
              {(["explore", "results"] as const).map((id) => (
                <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
                        className={clsx("-mb-px border-b-2 px-2.5 py-2 text-sm font-semibold", tab === id ? "border-pen text-pen" : "border-transparent text-muted hover:text-ink")}>
                  {id === "explore" ? "This view" : `Search results ${results.length}`}
                </button>
              ))}
              <button onClick={clearSearch} className="ml-auto inline-flex items-center gap-1 rounded-[6px] px-2 py-1 text-sm text-muted hover:bg-surface-2 hover:text-ink">
                <X className="size-3.5" aria-hidden /> Clear search
              </button>
            </div>
          ) : null}
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-4">
            {tab === "explore" && level.kind !== "areas" ? (
              <p className="mb-3 rounded-[8px] bg-surface-2 px-3 py-2 text-[0.8125rem] text-muted">{HINT[level.kind]}</p>
            ) : null}
            {!data ? null : tab === "results" && hl ? (
              <>
                <p className="px-1 text-sm text-muted">
                  {results.length
                    ? `Papers matching “${hl.query}”, best first. On the map, numbers show how many matches each area holds.`
                    : `No papers matched “${hl.query}”. Try broader words.`}
                </p>
                <ol className="mt-2">
                  {results.map((p, k) => (
                    <Row key={p.id} active={hover?.kind === "paper" && hover.id === p.id}
                         onEnter={() => setHover({ kind: "paper", id: p.id })} onLeave={() => setHover(null)} onClick={() => openPaper(p.id)}>
                      <span className="flex gap-2">
                        <span className="w-5 shrink-0 pt-0.5 text-xs text-faint tabular">{k + 1}</span>
                        <span className="min-w-0">
                          <span className="serif block text-[0.9375rem] leading-snug text-ink">{p.t}</span>
                          <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
                            {areaById.get(p.c) ? <i className="inline-block size-2 rounded-full" style={{ background: areaById.get(p.c)!.color }} aria-hidden /> : null}
                            {areaById.get(p.c)?.name ?? "Unclustered"}, {p.d.slice(0, 4)}
                          </span>
                        </span>
                      </span>
                    </Row>
                  ))}
                </ol>
              </>
            ) : level.kind === "areas" ? (
              <>
                <h2 className="serif text-[1.25rem] text-ink">{fmtInt(bubbles.length)} research areas</h2>
                <p className="mt-1 text-sm text-muted">{HINT.areas}</p>
                <label htmlFor="af" className="sr-only">Filter areas</label>
                <Input id="af" value={areaFilter} onChange={(e) => setAreaFilter(e.target.value)} placeholder="Filter areas by name" className="mt-3 h-9" />
                <ul className="mt-2">
                  {[...areas].sort((a, b) => b.size - a.size).map((a) => {
                    const g = growth.get(a.id);
                    const trend = g?.reliable && g.growth_ci ? (g.growth_ci[0] > 1 ? "growing" : g.growth_ci[1] < 1 ? "slowing" : null) : null;
                    return (
                      <Row key={a.id} active={hover?.kind === "area" && hover.id === a.id}
                           onEnter={() => setHover({ kind: "area", id: a.id })} onLeave={() => setHover(null)} onClick={() => openArea(a.id)}>
                        <span className="flex items-center gap-2.5">
                          <span className="size-3 shrink-0 rounded-full" style={{ background: a.color }} aria-hidden />
                          <span className="min-w-0 flex-1 truncate text-[0.9375rem] text-ink-2">{a.name}</span>
                          {trend ? <span className={clsx("text-xs", trend === "growing" ? "text-verd" : "text-brick")}>{trend}</span> : null}
                          {searchCounts?.get(a.id) ? <span className="rounded-full bg-mark/60 px-1.5 text-xs font-semibold text-ink">{searchCounts.get(a.id)}</span> : null}
                          <span className="w-12 shrink-0 text-right text-xs text-faint">{fmtInt(a.size)}</span>
                        </span>
                      </Row>
                    );
                  })}
                </ul>
                <p className="mt-4 px-1 text-xs text-faint">
                  Keys: / search, Esc back, + and − zoom, F fit. Drag to move, scroll to zoom.
                </p>
              </>
            ) : level.kind === "area" && area ? (
              <>
                <p className="flex items-center gap-2 text-sm text-muted">
                  <span className="size-3 rounded-full" style={{ background: area.color }} aria-hidden /> Research area
                </p>
                <h2 className="serif mt-1 text-[1.375rem] leading-snug text-ink">{area.name}</h2>
                <p className="mt-1 text-sm text-muted">
                  {fmtInt(area.size)} papers in the collection; the map shows the {fmtInt(dots.length)} most cited.
                </p>
                <Link href={`/areas/${area.id}`} className="mt-2 inline-block text-sm font-medium text-pen underline underline-offset-2">
                  Area details, trends and open problems
                </Link>
                {relatedAreas.length ? (
                  <>
                    <h3 className="mt-5 text-sm font-semibold text-ink">Related areas</h3>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {relatedAreas.map((r) => (
                        <button key={r.id} onClick={() => openArea(r.id)} className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[0.8125rem] text-ink-2 hover:border-pen hover:text-pen">
                          <i className="inline-block size-2 rounded-full" style={{ background: r.color }} aria-hidden />
                          {r.name}
                        </button>
                      ))}
                    </div>
                  </>
                ) : null}
                <h3 className="mt-5 text-sm font-semibold text-ink">Most cited papers here</h3>
                <ol className="mt-1">
                  {topPapers.map((d) => (
                    <Row key={d.id} active={hover?.kind === "paper" && hover.id === d.id}
                         onEnter={() => setHover({ kind: "paper", id: d.id })} onLeave={() => setHover(null)} onClick={() => openPaper(d.id)}>
                      <span className="serif block text-[0.9375rem] leading-snug text-ink">{d.title}</span>
                      <span className="mt-0.5 block text-xs text-muted">{d.year}{d.ci ? `, ${fmtInt(d.ci)} citations` : ""}</span>
                    </Row>
                  ))}
                </ol>
              </>
            ) : level.kind === "paper" ? (
              <>
                {detail.data ? (
                  <>
                    {detail.data.area ? (
                      <button onClick={() => openArea(detail.data!.area!.id)} className="flex items-center gap-2 text-sm text-pen hover:underline">
                        <span className="size-2.5 rounded-full" style={{ background: areaById.get(detail.data.area.id)?.color ?? OUTSIDE }} aria-hidden />
                        {detail.data.area.name}
                      </button>
                    ) : null}
                    <h2 className="serif mt-1.5 text-[1.3125rem] leading-snug text-ink">{detail.data.title}</h2>
                    <p className="mt-1 text-sm text-muted">
                      {shortAuthors(detail.data.authors)}, {fmtDate(detail.data.date)}
                      {detail.data.cited_by_count ? `, ${fmtInt(detail.data.cited_by_count)} citations` : ""}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <SavePaperButton paperId={detail.data.paper_id} compact source="map" />
                      <Link href={paperHref(detail.data.paper_id)} className="inline-flex h-8 items-center rounded-[7px] border border-line-strong px-2.5 text-sm font-medium text-ink-2 hover:border-pen hover:text-pen">
                        Open paper
                      </Link>
                    </div>
                    <p className="mt-4 line-clamp-6 text-[0.9375rem] leading-relaxed text-ink-2">{detail.data.abstract}</p>
                  </>
                ) : (
                  <Skeleton className="h-40" />
                )}
                <h3 className="mt-5 text-sm font-semibold text-ink">Closest papers</h3>
                <p className="text-xs text-muted">Select one to move the map to it.</p>
                <ol className="mt-1">
                  {(similar.data?.results ?? []).map((r) => (
                    <Row key={r.paper_id} active={hover?.kind === "paper" && hover.id === r.paper_id}
                         onEnter={() => setHover({ kind: "paper", id: r.paper_id })} onLeave={() => setHover(null)} onClick={() => openPaper(r.paper_id)}>
                      <span className="serif block text-[0.9375rem] leading-snug text-ink">{r.title}</span>
                      <span className="mt-1 flex items-center gap-2 text-xs text-muted">
                        <span className="h-1.5 w-12 rounded-full bg-surface-2">
                          <span className="block h-1.5 rounded-full bg-pen/70" style={{ width: `${Math.round((r.sim ?? 0) * 100)}%` }} />
                        </span>
                        similarity {(r.sim ?? 0).toFixed(2)}, {r.date.slice(0, 4)}{r.in_collection ? "" : ", found online"}
                      </span>
                    </Row>
                  ))}
                </ol>
              </>
            ) : null}
          </div>
        </aside>
      </div>
    </div>
  );
}
