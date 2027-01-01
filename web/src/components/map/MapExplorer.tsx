"use client";

/** The map with its toolbar and side panel. Used for the whole collection (/map) and inside a topic. */
import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { ArrowLeft, ChevronRight, List, Map as MapIcon, Minus, Plus, Scan, Search, X } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DotLink, EgoRoot, Hover, Level, ZoomCmd } from "@/components/map/AtlasMap";
import { type Layer, LAYERS, RELATION_TITLE, RELATIONS, relationText } from "@/components/map/layers";
import { layoutAreaPapers, layoutAreas, layoutEgo, layoutTopic, truncate } from "@/components/map/layout";
import { SavePaperButton } from "@/components/paper";
import { Button, Callout, ErrorState, Input, Skeleton, Spinner } from "@/components/ui";
import { api } from "@/lib/api";
import { fmtDate, fmtInt, paperHref, plural, shortAuthors } from "@/lib/format";
import type { AreaSummary, MapOverview, MapPaper, MapPaperDetail, MapPapers, PaperDetail } from "@/lib/types";

const AtlasMap = dynamic(() => import("@/components/map/AtlasMap"), {
  ssr: false,
  loading: () => <Waiting>Drawing the map…</Waiting>,
});

const OUTSIDE = "#8a97a3";
const NO_LINKS: Record<Layer, DotLink[]> = { cites: [], shared: [], similar: [] };
const NO_AREA_LINKS: Record<Layer, number[][]> = { cites: [], shared: [], similar: [] };

function Waiting({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full min-h-40 items-center justify-center gap-2 text-muted"><Spinner /> {children}</div>;
}

const iconButton = "inline-flex size-9 items-center justify-center rounded-[7px] text-ink-2 hover:bg-surface-2 hover:text-ink";

function Row({ active, onEnter, onLeave, onClick, children }: {
  active?: boolean;
  onEnter?: () => void;
  onLeave?: () => void;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <li>
      <button onMouseEnter={onEnter} onMouseLeave={onLeave} onFocus={onEnter} onBlur={onLeave} onClick={onClick}
              className={clsx("w-full rounded-[8px] px-2.5 py-2 text-left transition-colors", active ? "bg-pen-soft" : "hover:bg-surface-2")}>
        {children}
      </button>
    </li>
  );
}

function LayerSwitches({ on, counts, onToggle }: { on: Record<Layer, boolean>; counts: Record<Layer, number>; onToggle: (l: Layer) => void }) {
  return (
    <fieldset className="flex flex-wrap gap-0.5 sm:gap-1.5">
      <legend className="sr-only">Links to show</legend>
      {LAYERS.map((l) => {
        const none = counts[l.id] === 0;
        return (
          <button key={l.id} type="button" aria-pressed={on[l.id] && !none} disabled={none} onClick={() => onToggle(l.id)}
                  title={none ? "No links of this kind here" : l.help}
                  className={clsx("inline-flex h-8 items-center gap-1.5 rounded-[7px] border px-1.5 text-[0.8125rem] sm:gap-2 sm:px-2.5 font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                    on[l.id] && !none ? "border-line-strong bg-surface text-ink" : "border-transparent bg-surface/70 text-muted hover:text-ink")}>
            <svg width="22" height="10" aria-hidden className={clsx("max-sm:w-4", on[l.id] && !none ? "" : "opacity-40")}>
              <line x1="1" y1="5" x2={l.id === "cites" ? 18 : 21} y2="5" stroke={l.color} strokeWidth="2.2" strokeDasharray={l.dash} />
              {l.id === "cites" ? <path d="M14 1l5 4-5 4" fill="none" stroke={l.color} strokeWidth="2" /> : null}
            </svg>
            <span className="sm:hidden">{l.short ?? l.label}</span>
            <span className="hidden sm:inline">{l.label}</span>
          </button>
        );
      })}
    </fieldset>
  );
}

export function MapExplorer({ topicKey, topicName, initial, className }: {
  topicKey?: string;
  topicName?: string;
  initial?: Level;
  className?: string;
}) {
  const home = useMemo<Level>(() => (topicKey ? { kind: "topic", key: topicKey } : { kind: "areas" }), [topicKey]);
  const [level, setLevel] = useState<Level>(initial ?? home);
  const history = useRef<Level[]>([]);
  const [hover, setHover] = useState<Hover>(null);
  const [zoomCmd, setZoomCmd] = useState<ZoomCmd | null>(null);
  const [layers, setLayers] = useState<Record<Layer, boolean>>({ cites: true, shared: false, similar: true });
  const [view, setView] = useState<"map" | "list">("map"); // phones show one at a time
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"explore" | "results">("explore");
  const [areaFilter, setAreaFilter] = useState("");
  const [narrow, setNarrow] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const reduced = useMemo(() => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches, []);

  useEffect(() => {
    const m = window.matchMedia("(max-width: 767px)");
    const set = () => setNarrow(m.matches);
    set();
    m.addEventListener("change", set);
    return () => m.removeEventListener("change", set);
  }, []);

  // ---- data: one request per level --------------------------------------------------------------
  const areaId = level.kind === "area" ? level.id : null;
  const paperId = level.kind === "paper" ? level.id : null;
  const overview = useQuery({ queryKey: ["map"], queryFn: () => api.get<MapOverview>("/map"), staleTime: Infinity });
  const growthQ = useQuery({ queryKey: ["areas"], queryFn: () => api.get<AreaSummary[]>("/areas"), staleTime: 10 * 60_000, enabled: !topicKey });
  const found = useQuery({ queryKey: ["map-search", query], queryFn: () => api.get<MapPaper[]>("/map/search", { q: query, k: 60 }), enabled: !!query, staleTime: 10 * 60_000 });
  const results = useMemo(() => (query ? found.data ?? [] : []), [query, found.data]);
  const include = areaId === null ? "" : results.filter((p) => p.c === areaId).map((p) => p.id).join(",");
  const areaQ = useQuery({ queryKey: ["map-area", areaId, include], queryFn: () => api.get<MapPapers>(`/map/area/${areaId}`, { include: include || undefined }), enabled: areaId !== null, staleTime: Infinity });
  const topicQ = useQuery({ queryKey: ["map-topic", topicKey], queryFn: () => api.get<MapPapers>(`/map/topic/${topicKey}`), enabled: !!topicKey, staleTime: Infinity });
  const paperQ = useQuery({ queryKey: ["map-paper", paperId], queryFn: () => api.get<MapPaperDetail>("/map/paper", { id: paperId! }), enabled: !!paperId, staleTime: Infinity });
  const detail = useQuery({ queryKey: ["paper", paperId], queryFn: () => api.get<PaperDetail>("/papers/detail", { id: paperId! }), enabled: !!paperId });
  const current = level.kind === "areas" ? overview : level.kind === "area" ? areaQ : level.kind === "topic" ? topicQ : paperQ;

  const areas = useMemo(() => overview.data?.areas ?? [], [overview.data]);
  const areaById = useMemo(() => new Map(areas.map((a) => [a.id, a])), [areas]);
  const growth = useMemo(() => new Map((growthQ.data ?? []).map((a) => [a.id, a])), [growthQ.data]);
  const bubbles = useMemo(() => layoutAreas(areas), [areas]);
  const areaLinks = (overview.data?.area_links ?? NO_AREA_LINKS) as Record<Layer, number[][]>;
  const colorOf = useMemo(() => (c: number) => areaById.get(c)?.color ?? OUTSIDE, [areaById]);
  const area = areaId !== null ? areaById.get(areaId) : undefined;

  const sheet = level.kind === "area" ? areaQ.data : level.kind === "topic" ? topicQ.data : undefined;
  const { dots, groups } = useMemo(() => {
    if (!sheet) return { dots: [], groups: [] };
    if (level.kind === "topic") return layoutTopic(sheet.papers, sheet.groups);
    return { dots: layoutAreaPapers(sheet.papers, area?.color ?? OUTSIDE), groups: [] };
  }, [sheet, level.kind, area]);
  const links = useMemo(() => {
    if (!sheet) return NO_LINKS;
    const named = (layer: Layer) => (sheet.links[layer] ?? []).map(([a, b, v]) => [sheet.papers[a].id, sheet.papers[b].id, v] as DotLink);
    return { cites: named("cites"), shared: named("shared"), similar: named("similar") };
  }, [sheet]);
  const ego = useMemo(
    () => (paperQ.data && paperId ? layoutEgo(paperQ.data.papers, paperQ.data.relations, layers, colorOf, narrow) : { nodes: [], groups: [] }),
    [paperQ.data, paperId, layers, colorOf, narrow],
  );
  const egoRoot = useMemo<EgoRoot | null>(() => {
    const p = paperQ.data?.papers[0];
    return p ? { id: p.id, title: p.t, ci: p.ci, year: p.d.slice(0, 4), color: colorOf(p.c) } : null;
  }, [paperQ.data, colorOf]);

  const counts = useMemo<Record<Layer, number>>(() => {
    const of = (l: Layer) => {
      if (level.kind === "areas") return areaLinks[l]?.length ?? 0;
      if (level.kind !== "paper") return links[l].length;
      const rel = paperQ.data?.relations;
      return rel ? (l === "cites" ? (rel.cites?.length ?? 0) + (rel.cited_by?.length ?? 0) : rel[l]?.length ?? 0) : 1;
    };
    return { cites: of("cites"), shared: of("shared"), similar: of("similar") };
  }, [level.kind, areaLinks, links, paperQ.data]);

  const searchIds = useMemo(() => (query && found.data ? new Set(results.map((p) => p.id)) : null), [query, found.data, results]);
  const searchCounts = useMemo(() => {
    if (!query || !found.data) return null;
    const m = new Map<number, number>();
    for (const p of results) if (p.c >= 0) m.set(p.c, (m.get(p.c) ?? 0) + 1);
    return m;
  }, [query, found.data, results]);
  const relatedAreas = useMemo(() => {
    if (areaId === null) return [];
    const w = new Map<number, number>();
    for (const l of LAYERS) for (const [a, b, v] of areaLinks[l.id] ?? []) if (a === areaId || b === areaId) w.set(a === areaId ? b : a, Math.max(w.get(a === areaId ? b : a) ?? 0, v));
    return [...w].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([id]) => areaById.get(id)).filter((a) => a !== undefined);
  }, [areaId, areaLinks, areaById]);

  // ---- navigation -------------------------------------------------------------------------------
  const go = (next: Level) => {
    history.current.push(level);
    setHover(null);
    setLevel(next);
  };
  const back = () => {
    setHover(null);
    setLevel(history.current.pop() ?? home);
  };
  const goHome = () => {
    history.current = [];
    setHover(null);
    setLevel(home);
  };
  const openArea = (id: number) => go({ kind: "area", id });
  const openPaper = (id: string) => {
    setTab("explore");
    if (id !== paperId) go({ kind: "paper", id });
  };
  const runSearch = () => {
    const q = text.trim();
    if (!q) return;
    setQuery(q);
    setTab("results");
    if (narrow) setView("list");
    if (level.kind === "paper") goHome();
  };
  const clearSearch = () => {
    setQuery("");
    setText("");
    setTab("explore");
  };
  const zoom = (kind: ZoomCmd["kind"]) => setZoomCmd({ kind, n: Date.now() });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) return;
      if (topicKey && !rootRef.current?.contains(el)) return; // inside a topic page, only when the map has focus
      if (e.key === "/" && searchRef.current) {
        e.preventDefault();
        searchRef.current.focus();
      } else if (e.key === "Escape" && level.kind !== home.kind) back();
      else if (e.key === "+" || e.key === "=") zoom("in");
      else if (e.key === "-") zoom("out");
      else if (e.key.toLowerCase() === "f") zoom("fit");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const paperArea = detail.data?.area ? areaById.get(detail.data.area.id) : undefined;
  const crumbArea = level.kind === "area" ? area : level.kind === "paper" && !topicKey ? paperArea : undefined;
  const homeLabel = topicKey ? "Whole topic" : "All areas";
  const hoverPaper = (id: string) => ({
    active: hover?.kind === "paper" && hover.id === id,
    onEnter: () => setHover({ kind: "paper", id }),
    onLeave: () => setHover(null),
    onClick: () => openPaper(id),
  });
  const searchPanel = tab === "results" && !!query;

  return (
    <div ref={rootRef} className={clsx("flex min-h-0 flex-col", className)}>
      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2 md:px-5">
        <nav aria-label="Where you are on the map" className="flex min-w-0 flex-1 items-center gap-1 text-[0.9375rem]">
          {level.kind !== home.kind ? (
            <button onClick={back} className={clsx(iconButton, "-ml-2 shrink-0")} aria-label="Back" title="Back (Esc)"><ArrowLeft className="size-4" /></button>
          ) : null}
          <button onClick={goHome} className={clsx("whitespace-nowrap font-semibold", level.kind === home.kind ? "text-ink" : "text-pen hover:underline")}>{homeLabel}</button>
          {crumbArea ? (
            <>
              <ChevronRight className="size-4 shrink-0 text-faint" aria-hidden />
              <button onClick={() => (level.kind === "area" ? undefined : openArea(crumbArea.id))}
                      className={clsx("min-w-0 truncate font-semibold", level.kind === "area" ? "text-ink" : "text-pen hover:underline")}>
                {crumbArea.name}
              </button>
            </>
          ) : null}
          {level.kind === "paper" && egoRoot ? (
            <>
              <ChevronRight className="hidden size-4 shrink-0 text-faint sm:block" aria-hidden />
              <span className="hidden min-w-0 truncate font-semibold text-ink sm:block">{truncate(egoRoot.title, 60)}</span>
            </>
          ) : null}
        </nav>
        {!topicKey ? (
          <form className="flex w-full gap-2 sm:w-auto sm:min-w-[19rem]" onSubmit={(e) => { e.preventDefault(); runSearch(); }}>
            <label htmlFor="mq" className="sr-only">Find papers on the map</label>
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
              <Input ref={searchRef} id="mq" value={text} onChange={(e) => setText(e.target.value)} placeholder="Find papers on the map" className="h-9 pl-9" />
            </div>
            <Button type="submit" size="sm" className="h-9" loading={found.isFetching}>Find</Button>
          </form>
        ) : null}
        <div role="group" aria-label="Show" className="flex rounded-[8px] border border-line p-0.5 md:hidden">
          {(["map", "list"] as const).map((v) => (
            <button key={v} onClick={() => setView(v)} aria-pressed={view === v}
                    className={clsx("inline-flex h-8 items-center gap-1.5 rounded-[6px] px-3 text-sm font-medium", view === v ? "bg-ink text-paper" : "text-muted")}>
              {v === "map" ? <MapIcon className="size-4" aria-hidden /> : <List className="size-4" aria-hidden />} {v === "map" ? "Map" : "List"}
            </button>
          ))}
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(0,1fr)_22rem] lg:grid-cols-[minmax(0,1fr)_24rem]">
        {/* map */}
        <div className={clsx("relative min-h-[420px] md:block", view === "list" && "hidden")}>
          {current.isError ? (
            <div className="p-6"><ErrorState error={current.error} title="This part of the map didn't load" onRetry={() => current.refetch()} /></div>
          ) : !current.data || !overview.data ? (
            <Waiting>{level.kind === "paper" ? "Finding linked papers…" : "Loading the map…"}</Waiting>
          ) : (
            <AtlasMap level={level} bubbles={bubbles} areaLinks={areaLinks} dots={dots} links={links} groups={groups} layers={layers} ego={ego}
                      egoRoot={egoRoot} searchCounts={searchCounts} searchIds={searchIds} hover={hover} onHover={setHover} onOpenArea={openArea}
                      onOpenPaper={openPaper} zoomCmd={zoomCmd} reducedMotion={reduced} />
          )}
          {current.data ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between gap-1.5 p-2 sm:gap-2 sm:p-3">
              <div className="pointer-events-auto rounded-[10px] border border-line bg-paper/90 p-1 backdrop-blur">
                <LayerSwitches on={layers} counts={counts} onToggle={(l) => setLayers((s) => ({ ...s, [l]: !s[l] }))} />
              </div>
              <div className="pointer-events-auto flex flex-col rounded-[10px] border border-line bg-paper/90 p-0.5 backdrop-blur">
                <button className={iconButton} onClick={() => zoom("in")} aria-label="Zoom in" title="Zoom in (+)"><Plus className="size-4" /></button>
                <button className={iconButton} onClick={() => zoom("out")} aria-label="Zoom out" title="Zoom out (−)"><Minus className="size-4" /></button>
                <button className={iconButton} onClick={() => zoom("fit")} aria-label="Fit to screen" title="Fit to screen (F)"><Scan className="size-4" /></button>
              </div>
            </div>
          ) : null}
        </div>

        {/* panel */}
        <aside aria-label="Details" className={clsx("min-h-0 flex-col border-line bg-surface md:flex md:border-l", view === "list" ? "flex" : "hidden")}>
          {query ? (
            <div className="flex items-center gap-1 border-b border-line px-3 pt-2">
              <div role="tablist" aria-label="Panel" className="flex gap-1">
                {(["explore", "results"] as const).map((id) => (
                  <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
                          className={clsx("-mb-px border-b-2 px-2.5 py-2 text-sm font-semibold", tab === id ? "border-pen text-pen" : "border-transparent text-muted hover:text-ink")}>
                    {id === "explore" ? "This view" : `Results${found.data ? ` ${results.length}` : ""}`}
                  </button>
                ))}
              </div>
              <button onClick={clearSearch} className="ml-auto inline-flex items-center gap-1 rounded-[6px] px-2 py-1 text-sm text-muted hover:bg-surface-2 hover:text-ink">
                <X className="size-3.5" aria-hidden /> Clear search
              </button>
            </div>
          ) : null}
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-4">
            {searchPanel ? (
              found.isError ? <ErrorState error={found.error} onRetry={() => found.refetch()} /> : !found.data ? <Waiting>Searching…</Waiting> : (
                <>
                  <p className="px-1 text-sm text-muted">
                    {results.length ? `Papers matching “${query}”, best first. Numbers on the map show how many each area holds.` : `No papers matched “${query}”. Try broader words.`}
                  </p>
                  <ol className="mt-2">
                    {results.map((p) => (
                      <Row key={p.id} {...hoverPaper(p.id)}>
                        <PaperLine title={p.t} color={colorOf(p.c)} meta={`${areaById.get(p.c)?.name ?? "No area"}, ${p.d.slice(0, 4)}`} />
                      </Row>
                    ))}
                  </ol>
                </>
              )
            ) : level.kind === "areas" ? (
              <>
                <h2 className="serif text-[1.25rem] text-ink">{fmtInt(areas.length)} research areas</h2>
                <p className="mt-1 text-sm text-muted">Each bubble is an area, sized by its papers. Lines join the areas with the strongest links. Select one to open it.</p>
                <label htmlFor="af" className="sr-only">Filter areas by name</label>
                <Input id="af" value={areaFilter} onChange={(e) => setAreaFilter(e.target.value)} placeholder="Filter areas by name" className="mt-3 h-9" />
                <ul className="mt-2">
                  {areas.filter((a) => a.name.toLowerCase().includes(areaFilter.trim().toLowerCase())).map((a) => {
                    const g = growth.get(a.id);
                    const trend = g?.reliable && g.growth_ci ? (g.growth_ci[0] > 1 ? "growing" : g.growth_ci[1] < 1 ? "slowing" : null) : null;
                    return (
                      <Row key={a.id} active={hover?.kind === "area" && hover.id === a.id} onEnter={() => setHover({ kind: "area", id: a.id })}
                           onLeave={() => setHover(null)} onClick={() => openArea(a.id)}>
                        <span className="flex items-center gap-2.5">
                          <span className="size-3 shrink-0 rounded-full" style={{ background: a.color }} aria-hidden />
                          <span className="min-w-0 flex-1 truncate text-[0.9375rem] text-ink-2" title={a.name}>{a.name}</span>
                          {trend ? <span className={clsx("text-xs", trend === "growing" ? "text-verd" : "text-brick")}>{trend}</span> : null}
                          {searchCounts?.get(a.id) ? <span className="rounded-full bg-mark/60 px-1.5 text-xs font-semibold text-ink">{searchCounts.get(a.id)}</span> : null}
                          <span className="w-12 shrink-0 text-right text-xs text-muted tabular">{fmtInt(a.size)}</span>
                        </span>
                      </Row>
                    );
                  })}
                </ul>
                <p className="mt-4 hidden px-1 text-xs text-muted md:block">Drag to move, scroll to zoom. Keys: / to search, Esc to go back, + and − to zoom, F to fit.</p>
              </>
            ) : level.kind === "area" ? (
              <AreaPanel name={area?.name ?? ""} color={area?.color ?? OUTSIDE} id={level.id} total={areaQ.data?.total} shown={dots.length}>
                {relatedAreas.length ? (
                  <>
                    <h3 className="mt-5 text-sm font-semibold text-ink">Linked areas</h3>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {relatedAreas.map((r) => (
                        <button key={r.id} onClick={() => openArea(r.id)} className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-[0.8125rem] text-ink-2 hover:border-pen hover:text-pen">
                          <i className="inline-block size-2 shrink-0 rounded-full" style={{ background: r.color }} aria-hidden />
                          <span className="truncate">{r.name}</span>
                        </button>
                      ))}
                    </div>
                  </>
                ) : null}
                <h3 className="mt-5 text-sm font-semibold text-ink">Most cited here</h3>
                <ol className="mt-1">
                  {[...dots].sort((a, b) => b.ci - a.ci).slice(0, 40).map((d) => (
                    <Row key={d.id} {...hoverPaper(d.id)}><PaperLine title={d.title} meta={`${d.year}${d.ci ? `, ${plural(d.ci, "citation")}` : ""}`} /></Row>
                  ))}
                </ol>
              </AreaPanel>
            ) : level.kind === "topic" ? (
              <>
                <h2 className="serif text-[1.25rem] leading-snug text-ink">{topicName ?? "This topic"}</h2>
                <p className="mt-1 text-sm text-muted">
                  {plural(dots.length, "paper")} in {plural(groups.length, "sub-topic")}. Bigger dots have more citations. Select a paper to see what it builds on and what builds on it.
                </p>
                {groups.map((g) => (
                  <details key={g.id} className="mt-3 border-t border-line pt-3" open={groups.length <= 3}>
                    <summary className="flex cursor-pointer items-center gap-2 text-[0.9375rem] font-semibold text-ink">
                      <i className="inline-block size-2.5 shrink-0 rounded-full" style={{ background: g.color }} aria-hidden />
                      <span className="min-w-0 flex-1">{g.name}</span>
                      <span className="text-xs font-normal text-muted tabular">{g.size}</span>
                    </summary>
                    <ol className="mt-1">
                      {(topicQ.data?.papers ?? []).filter((p) => p.g === g.id).sort((a, b) => b.ci - a.ci).slice(0, 25).map((p) => (
                        <Row key={p.id} {...hoverPaper(p.id)}><PaperLine title={p.t} meta={`${p.d.slice(0, 4)}${p.ci ? `, ${plural(p.ci, "citation")}` : ""}`} /></Row>
                      ))}
                    </ol>
                  </details>
                ))}
              </>
            ) : (
              <>
                {detail.isError ? <ErrorState error={detail.error} onRetry={() => detail.refetch()} /> : !detail.data ? <Skeleton className="h-40" /> : (
                  <>
                    {paperArea ? (
                      <button onClick={() => openArea(paperArea.id)} className="flex items-center gap-2 text-left text-sm text-pen hover:underline">
                        <span className="size-2.5 shrink-0 rounded-full" style={{ background: paperArea.color }} aria-hidden /> {paperArea.name}
                      </button>
                    ) : null}
                    <h2 className="serif mt-1.5 text-[1.3125rem] leading-snug text-ink">{detail.data.title}</h2>
                    <p className="mt-1 text-sm text-muted">
                      {shortAuthors(detail.data.authors)}, {fmtDate(detail.data.date)}
                      {detail.data.cited_by_count ? `, ${plural(detail.data.cited_by_count, "citation")}` : ""}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Link href={paperHref(detail.data.paper_id)} className="inline-flex h-8 items-center rounded-[7px] bg-pen px-3 text-sm font-medium text-on-pen hover:bg-pen-hover">Open paper</Link>
                      <SavePaperButton paperId={detail.data.paper_id} topic={topicName} compact source="map" />
                    </div>
                    <p className="mt-4 line-clamp-5 text-[0.9375rem] leading-relaxed text-ink-2">{detail.data.abstract}</p>
                  </>
                )}
                {paperQ.data ? <Relations data={paperQ.data} colorOf={colorOf} row={hoverPaper} /> : null}
              </>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

function PaperLine({ title, meta, color }: { title: string; meta: string; color?: string }) {
  return (
    <>
      <span className="serif block text-[0.9375rem] leading-snug text-ink">{title}</span>
      <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
        {color ? <i className="inline-block size-2 shrink-0 rounded-full" style={{ background: color }} aria-hidden /> : null}
        {meta}
      </span>
    </>
  );
}

function AreaPanel({ name, color, id, total, shown, children }: { name: string; color: string; id: number; total?: number; shown: number; children: React.ReactNode }) {
  return (
    <>
      <p className="flex items-center gap-2 text-sm text-muted"><span className="size-3 rounded-full" style={{ background: color }} aria-hidden /> Research area</p>
      <h2 className="serif mt-1 text-[1.375rem] leading-snug text-ink">{name}</h2>
      {total ? (
        <p className="mt-1 text-sm text-muted">
          {total > shown ? `Showing ${fmtInt(shown)} of ${plural(total, "paper")}: the most cited and the newest.` : plural(total, "paper")} Select a paper to see what it builds on.
        </p>
      ) : null}
      <Link href={`/areas/${id}`} className="mt-2 inline-block text-sm font-medium text-pen underline underline-offset-2">Trends and open problems in this area</Link>
      {children}
    </>
  );
}

function Relations({ data, colorOf, row }: {
  data: MapPaperDetail;
  colorOf: (c: number) => string;
  row: (id: string) => { active: boolean; onEnter: () => void; onLeave: () => void; onClick: () => void };
}) {
  const noCitations = !(data.relations.cites?.length || data.relations.cited_by?.length || data.outside.length);
  return (
    <>
      {noCitations ? <Callout tone="info" className="mt-5">No citation links are known for this paper yet, so the map shows papers that are close in meaning.</Callout> : null}
      {RELATIONS.map((rel) => {
        const items = data.relations[rel] ?? [];
        if (!items.length) return null;
        const total = rel === "cites" || rel === "cited_by" ? data.totals[rel] : items.length;
        return (
          <section key={rel} className="mt-5">
            <h3 className="text-sm font-semibold text-ink">
              {RELATION_TITLE[rel]}
              <span className="ml-1.5 font-normal text-muted">{total > items.length ? `${items.length} most cited of ${fmtInt(total)}` : items.length}</span>
            </h3>
            <ol className="mt-1">
              {items.map(([i, v]) => {
                const p = data.papers[i];
                return <Row key={p.id} {...row(p.id)}><PaperLine title={p.t} color={colorOf(p.c)} meta={`${p.d.slice(0, 4)}, ${rel === "shared" || rel === "similar" ? relationText(rel, v) : `${plural(p.ci, "citation")}`}`} /></Row>;
              })}
            </ol>
          </section>
        );
      })}
      {data.outside.length ? (
        <section className="mt-5">
          <h3 className="text-sm font-semibold text-ink">Also cites, outside the collection</h3>
          <ul className="mt-1">
            {data.outside.map((w) => (
              <li key={w.title} className="px-2.5 py-2">
                {w.url ? <a href={w.url} target="_blank" rel="noopener noreferrer" className="serif block text-[0.9375rem] leading-snug text-ink hover:text-pen">{w.title}</a>
                       : <span className="serif block text-[0.9375rem] leading-snug text-ink">{w.title}</span>}
                <span className="text-xs text-muted">{w.year ? `${w.year}, ` : ""}cited by {plural(w.n_citing, "paper")} here</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
