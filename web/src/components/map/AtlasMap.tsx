"use client";

/**
 * The research map, drawn in SVG at three levels so each view answers one question:
 *   areas – which research areas exist, how big they are, which are related (non-overlapping bubbles);
 *   area  – which papers make up one area and which matter most (titled by citations);
 *   paper – which papers are closest to one paper (a ring around it, every title readable).
 * Shapes live in world coordinates under one pan/zoom transform; all text is placed in screen space so it stays
 * crisp, never scales, and never runs off the edge.
 */
import { useEffect, useMemo, useRef } from "react";
import {
  type Bubble,
  type Dot,
  type EgoNode,
  fitTransform,
  type LabelBox,
  placeDotLabels,
  truncate,
  textWidth,
  twoLines,
  wrapName,
} from "./layout";
import type { Payload } from "./types";
import { usePanZoom } from "./usePanZoom";

export type Level = { kind: "areas" } | { kind: "area"; id: number } | { kind: "paper"; id: string };
export type Hover = { kind: "area"; id: number } | { kind: "paper"; id: string } | null;
export interface ZoomCmd {
  kind: "in" | "out" | "fit";
  n: number;
}
export interface EgoRoot {
  id: string;
  title: string;
  ci: number;
  year: string;
  color: string;
}

interface Props {
  data: Payload;
  level: Level;
  bubbles: Bubble[];
  dots: Dot[];
  ego: EgoNode[];
  egoRoot: EgoRoot | null;
  searchCounts: Map<number, number> | null;
  searchIds: Set<string> | null;
  hover: Hover;
  onHover: (h: Hover) => void;
  onOpenArea: (id: number) => void;
  onOpenPaper: (id: string) => void;
  zoomCmd: ZoomCmd | null;
  reducedMotion: boolean;
}

const MARK = "#f2b705";
const PEN = "var(--pen)";
const UI = "var(--font-schibsted), system-ui, sans-serif";
const SERIF = "var(--font-newsreader), Georgia, serif";

function relatedAreas(edges: [number, number, number][], id: number, n = 5): number[] {
  return edges
    .filter(([a, b]) => a === id || b === id)
    .sort((x, y) => y[2] - x[2])
    .slice(0, n)
    .map(([a, b]) => (a === id ? b : a));
}

export default function AtlasMap(props: Props) {
  const { level, bubbles, dots, ego, egoRoot, hover, onHover, searchCounts, searchIds } = props;
  const { ref, size, t, animateTo, zoomAt, wasDrag, setLimits } = usePanZoom(props.reducedMotion);
  const { width, height } = size;

  // ---- fit the camera whenever the level (or its content) changes -----------------------------------
  const contentBox = useMemo<[number, number, number, number] | null>(() => {
    if (level.kind === "areas") {
      if (!bubbles.length) return null;
      return [
        Math.min(...bubbles.map((b) => b.x - b.r)), Math.min(...bubbles.map((b) => b.y - b.r)),
        Math.max(...bubbles.map((b) => b.x + b.r)), Math.max(...bubbles.map((b) => b.y + b.r + 14)),
      ];
    }
    if (level.kind === "area") {
      if (!dots.length) return null;
      return [Math.min(...dots.map((d) => d.x)), Math.min(...dots.map((d) => d.y)),
              Math.max(...dots.map((d) => d.x)), Math.max(...dots.map((d) => d.y))];
    }
    if (!ego.length) return [-200, -120, 200, 120];
    const ys = ego.map((e) => e.y);
    // Leave room for the titles on both sides.
    return [-330 - 250, Math.min(...ys, -60) - 40, 330 + 250, Math.max(...ys, 60) + 70];
  }, [level.kind, bubbles, dots, ego]);
  const levelKey = level.kind === "areas" ? "areas" : level.kind === "area" ? `area:${level.id}` : `paper:${level.id}`;
  const fitRef = useRef(1);
  useEffect(() => {
    if (!contentBox || !width || !height) return;
    const pad = level.kind === "area" ? 70 : 40;
    const target = fitTransform(contentBox, width, height, pad);
    fitRef.current = target.k;
    setLimits(target.k * 0.4, target.k * 10);
    animateTo(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [levelKey, contentBox, width, height]);

  useEffect(() => {
    const c = props.zoomCmd;
    if (!c || !width) return;
    if (c.kind === "fit" && contentBox) animateTo(fitTransform(contentBox, width, height, level.kind === "area" ? 70 : 40));
    else zoomAt(c.kind === "in" ? 1.5 : 1 / 1.5, width / 2, height / 2, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.zoomCmd]);

  const sx = (x: number) => x * t.k + t.x;
  const sy = (y: number) => y * t.k + t.y;
  const click = (fn: () => void) => () => {
    if (!wasDrag()) fn();
  };
  const keyOpen = (fn: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fn();
    }
  };

  // ======================================================================================================
  // Level 1: areas
  // ======================================================================================================
  const hoverArea = hover?.kind === "area" ? hover.id : null;
  const related = useMemo(
    () => (hoverArea !== null ? new Set(relatedAreas(props.data.areaEdges, hoverArea)) : null),
    [hoverArea, props.data.areaEdges],
  );
  const byId = useMemo(() => new Map(bubbles.map((b) => [b.id, b])), [bubbles]);

  const areaLabels = useMemo(() => {
    if (level.kind !== "areas") return [];
    const placed: LabelBox[] = [];
    const out: { id: number; lines: string[]; x: number; y: number; inside: boolean; count: boolean; fs: number }[] = [];
    // Name the hovered area first, then areas holding search matches, then the largest.
    const rank = (x: Bubble) => (x.id === hoverArea ? 2e9 : (searchCounts?.get(x.id) ?? 0) * 1e6 + x.size);
    const order = [...bubbles].sort((a, b) => rank(b) - rank(a));
    for (const b of order) {
      const cx = sx(b.x);
      const cy = sy(b.y);
      const R = b.r * t.k;
      if (cx + R < 0 || cy + R < 0 || cx - R > width || cy - R > height) continue;
      let lines = twoLines(b.name);
      const fs = 13.5;
      // Inside the bubble when the name fits (wrapping to three short lines if that helps).
      const fitsInside = (ls: string[], size: number) => {
        const w = Math.max(...ls.map((l) => textWidth(l, size, true)));
        const h = ls.length * (size + 3);
        // The text block must sit inside the circle: check its corners against the radius.
        return Math.hypot(w / 2 + 4, h / 2 + 2) <= R;
      };
      const options: [string[], number][] = [[lines, fs], [wrapName(b.name, 13, 3), fs], [wrapName(b.name, 10, 3), fs],
        [wrapName(b.name, 12, 3), 12], [wrapName(b.name, 9, 3), 12]];
      const inside = options.find(([ls, size]) => fitsInside(ls, size));
      if (inside) {
        const count = R > 44 && fitsInside([...inside[0], "0000 papers"], inside[1]);
        out.push({ id: b.id, lines: inside[0], x: cx, y: cy - (count ? 7 : 0), inside: true, count, fs: inside[1] });
        placed.push({ x0: cx - R, y0: cy - R, x1: cx + R, y1: cy + R });
        continue;
      }
      lines = twoLines(b.name);
      const lw = Math.max(...lines.map((l) => textWidth(l, fs, true)));
      const lh = lines.length * (fs + 3);
      // Outside: try below, above, right, left. A name may cross another bubble's outline (its halo keeps it
      // legible) but never another name or the middle of another bubble.
      const cores = bubbles.filter((o) => o.id !== b.id).map((o) => ({ x: sx(o.x), y: sy(o.y), r: o.r * t.k * 0.55 }));
      const hitsCore = (box: LabelBox) => cores.some((c) => {
        const nx = Math.max(box.x0, Math.min(c.x, box.x1));
        const ny = Math.max(box.y0, Math.min(c.y, box.y1));
        return Math.hypot(c.x - nx, c.y - ny) < c.r;
      });
      const hitsLabel = (box: LabelBox) => placed.some((q) => box.x0 < q.x1 && box.x1 > q.x0 && box.y0 < q.y1 && box.y1 > q.y0);
      const candidates: { box: LabelBox; x: number; y: number }[] = [
        { box: { x0: cx - lw / 2 - 3, y0: cy + R + 2, x1: cx + lw / 2 + 3, y1: cy + R + 4 + lh }, x: cx, y: cy + R + 3 + fs / 2 + 1 },
        { box: { x0: cx - lw / 2 - 3, y0: cy - R - 4 - lh, x1: cx + lw / 2 + 3, y1: cy - R - 2 }, x: cx, y: cy - R - 3 - lh + fs / 2 + 1 },
        { box: { x0: cx + R + 3, y0: cy - lh / 2, x1: cx + R + 9 + lw, y1: cy + lh / 2 }, x: cx + R + 6 + lw / 2, y: cy - lh / 2 + fs / 2 + 1 },
        { box: { x0: cx - R - 9 - lw, y0: cy - lh / 2, x1: cx - R - 3, y1: cy + lh / 2 }, x: cx - R - 6 - lw / 2, y: cy - lh / 2 + fs / 2 + 1 },
      ];
      // The hovered area, and areas holding search matches, always try to get their name on the map.
      const isHover = b.id === hoverArea;
      const important = isHover || (searchCounts?.get(b.id) ?? 0) > 0;
      const inView = (c: { box: LabelBox }) => c.box.x0 > 2 && c.box.x1 < width - 2 && c.box.y0 > 2 && c.box.y1 < height - 2;
      const pick = candidates.find((c) => inView(c) && !hitsLabel(c.box) && !hitsCore(c.box)) ??
        (important ? candidates.find((c) => inView(c) && !hitsLabel(c.box)) ?? (isHover ? candidates[0] : null) : null);
      if (pick) {
        out.push({ id: b.id, lines, x: pick.x, y: pick.y + ((lines.length - 1) * 16.5) / 2, inside: false, count: false, fs });
        placed.push(pick.box);
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level.kind, bubbles, t, width, height, hoverArea, searchCounts]);

  // ======================================================================================================
  // Level 2: one area's papers
  // ======================================================================================================
  const hoverPaper = hover?.kind === "paper" ? hover.id : null;
  const dotLabels = useMemo(() => {
    if (level.kind !== "area") return [];
    const prio = (d: Dot) => (d.id === hoverPaper ? 0 : searchIds?.has(d.id) ? 1 : 2);
    const items = [...dots]
      .sort((a, b) => prio(a) - prio(b) || b.ci - a.ci)
      .map((d) => ({ key: d.id, sx: sx(d.x), sy: sy(d.y), r: d.r, text: truncate(d.title, 58), force: d.id === hoverPaper }));
    const zoomed = t.k / (fitRef.current || 1);
    const max = Math.round(Math.min(40, 12 * Math.max(1, zoomed)));
    return placeDotLabels(items, width, height, 12.5, [], max);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level.kind, dots, t, width, height, hoverPaper, searchIds]);

  // ======================================================================================================
  // Level 3: a paper and its closest papers
  // ======================================================================================================
  const egoLabels = useMemo(() => {
    if (level.kind !== "paper") return [];
    return ego.map((n) => {
      const x = sx(n.x);
      const y = sy(n.y);
      const room = n.side === "right" ? width - (x + n.r + 8) - 8 : x - n.r - 8 - 8;
      const maxChars = Math.max(18, Math.min(60, Math.floor(room / (12.5 * 0.56))));
      return { key: n.id, x: n.side === "right" ? x + n.r + 7 : x - n.r - 7, y, text: truncate(n.title, maxChars),
               anchor: (n.side === "right" ? "start" : "end") as "start" | "end" };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level.kind, ego, t, width, height]);

  // ---- tooltip --------------------------------------------------------------------------------------
  const tip = useMemo(() => {
    if (!hover) return null;
    if (hover.kind === "area" && level.kind === "areas") {
      const b = byId.get(hover.id);
      if (!b) return null;
      const n = searchCounts?.get(b.id);
      return { x: sx(b.x), y: sy(b.y) - b.r * t.k, title: b.name,
               meta: `${b.size.toLocaleString("en-US")} papers${n ? `, ${n} search matches` : ""}. Select to open.` };
    }
    if (hover.kind === "paper") {
      if (level.kind === "area") {
        const d = dots.find((x) => x.id === hover.id);
        if (!d) return null;
        const p = props.data.papers[d.i];
        return { x: sx(d.x), y: sy(d.y) - d.r, title: d.title,
                 meta: `${p ? p.au.split(";").slice(0, 3).join(", ") : ""}${p && p.au.split(";").length > 3 ? " et al." : ""}, ${d.year}${d.ci ? `, ${d.ci.toLocaleString("en-US")} citations` : ""}. Select to see its closest papers.` };
      }
      if (level.kind === "paper") {
        const n = ego.find((x) => x.id === hover.id);
        if (!n) return null;
        return { x: sx(n.x), y: sy(n.y) - n.r, title: n.title,
                 meta: `${n.year}${n.ci ? `, ${n.ci.toLocaleString("en-US")} citations` : ""}, similarity ${n.sim.toFixed(2)}${n.inCollection ? "" : ", found online"}. Select to move to it.` };
      }
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hover, level.kind, t, bubbles, dots, ego, searchCounts]);

  const searching = !!searchIds;

  return (
    <div ref={ref} className="map-sheet absolute inset-0 overflow-hidden" onPointerLeave={() => onHover(null)}>
      {width > 0 ? (
        <svg width={width} height={height} className="block select-none" role="presentation">
          {/* ---------------- shapes (world coordinates) ---------------- */}
          <g transform={`translate(${t.x} ${t.y}) scale(${t.k})`}>
            {level.kind === "areas" ? (
              <>
                {hoverArea !== null && related
                  ? [...related].map((id) => {
                      const a = byId.get(hoverArea);
                      const b = byId.get(id);
                      if (!a || !b) return null;
                      return <line key={id} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={a.color} strokeOpacity={0.55}
                                   strokeWidth={2} vectorEffect="non-scaling-stroke" strokeDasharray="5 4" />;
                    })
                  : null}
                {bubbles.map((b) => {
                  const isHover = b.id === hoverArea;
                  const dim = (hoverArea !== null && !isHover && !related?.has(b.id)) ||
                    (searching && !searchCounts?.get(b.id) && !isHover);
                  return (
                    <g key={b.id} role="button" tabIndex={0} aria-label={`${b.name}, ${b.size} papers. Open this area.`}
                       className="cursor-pointer outline-none" opacity={dim ? 0.28 : 1}
                       onPointerEnter={() => onHover({ kind: "area", id: b.id })} onFocus={() => onHover({ kind: "area", id: b.id })}
                       onClick={click(() => props.onOpenArea(b.id))} onKeyDown={keyOpen(() => props.onOpenArea(b.id))}>
                      <circle cx={b.x} cy={b.y} r={b.r} style={{ fill: `color-mix(in srgb, ${b.color} ${isHover ? 38 : 22}%, var(--surface))` }} stroke={b.color}
                              strokeWidth={isHover ? 3 : 1.6} vectorEffect="non-scaling-stroke" />
                    </g>
                  );
                })}
              </>
            ) : null}

            {level.kind === "area"
              ? dots.map((d) => {
                  const isHover = d.id === hoverPaper;
                  const match = searchIds?.has(d.id);
                  const r = (isHover ? d.r + 2.5 : d.r) / t.k;
                  return (
                    <g key={d.id} role="button" tabIndex={0} aria-label={`${d.title}, ${d.year}. See its closest papers.`}
                       className="cursor-pointer outline-none" opacity={searching && !match && !isHover ? 0.35 : 1}
                       onPointerEnter={() => onHover({ kind: "paper", id: d.id })} onFocus={() => onHover({ kind: "paper", id: d.id })}
                       onClick={click(() => props.onOpenPaper(d.id))} onKeyDown={keyOpen(() => props.onOpenPaper(d.id))}>
                      {match ? <circle cx={d.x} cy={d.y} r={r + 4 / t.k} fill="none" stroke={MARK} strokeWidth={3}
                                       vectorEffect="non-scaling-stroke" /> : null}
                      <circle cx={d.x} cy={d.y} r={r} fill={d.color} stroke={isHover ? PEN : "var(--paper)"}
                              strokeWidth={isHover ? 2.5 : 1} vectorEffect="non-scaling-stroke" />
                    </g>
                  );
                })
              : null}

            {level.kind === "paper" ? (
              <>
                {ego.map((n) => (
                  <line key={`e-${n.id}`} x1={0} y1={0} x2={n.x} y2={n.y} stroke={PEN}
                        strokeOpacity={n.id === hoverPaper ? 0.85 : 0.22} strokeWidth={1 + 2.5 * n.sim}
                        vectorEffect="non-scaling-stroke" />
                ))}
                {ego.map((n) => {
                  const isHover = n.id === hoverPaper;
                  return (
                    <g key={n.id} role="button" tabIndex={0} aria-label={`${n.title}, similarity ${n.sim.toFixed(2)}. Move to this paper.`}
                       className="cursor-pointer outline-none"
                       onPointerEnter={() => onHover({ kind: "paper", id: n.id })} onFocus={() => onHover({ kind: "paper", id: n.id })}
                       onClick={click(() => props.onOpenPaper(n.id))} onKeyDown={keyOpen(() => props.onOpenPaper(n.id))}>
                      <circle cx={n.x} cy={n.y} r={(isHover ? n.r + 2.5 : n.r) / t.k} fill={n.inCollection ? n.color : "var(--surface)"}
                              stroke={n.inCollection ? (isHover ? PEN : "var(--paper)") : n.color}
                              strokeWidth={isHover ? 2.5 : n.inCollection ? 1 : 2} vectorEffect="non-scaling-stroke" />
                    </g>
                  );
                })}
                {egoRoot ? (
                  <circle cx={0} cy={0} r={13 / t.k} fill={egoRoot.color} stroke={PEN} strokeWidth={3} vectorEffect="non-scaling-stroke" />
                ) : null}
              </>
            ) : null}
          </g>

          {/* ---------------- text (screen coordinates) ---------------- */}
          <g className="pointer-events-none" style={{ fontFamily: UI }}>
            {level.kind === "areas"
              ? areaLabels.map((l) => {
                  const b = byId.get(l.id)!;
                  const n = searchCounts?.get(l.id);
                  const dim = (hoverArea !== null && l.id !== hoverArea && !related?.has(l.id)) ||
                    (searching && !n && l.id !== hoverArea);
                  return (
                    <g key={l.id} opacity={dim ? 0.3 : 1}>
                      <text x={l.x} y={l.y - ((l.lines.length - 1) * (l.fs + 3)) / 2} textAnchor="middle" dominantBaseline="middle"
                            className="map-text" style={{ fontFamily: SERIF, fontSize: l.fs, fontWeight: l.id === hoverArea ? 600 : 500 }}>
                        {l.lines.map((line, k) => (
                          <tspan key={k} x={l.x} dy={k === 0 ? 0 : l.fs + 3}>{line}</tspan>
                        ))}
                      </text>
                      {l.count ? (
                        <text x={l.x} y={l.y + (l.lines.length * (l.fs + 3)) / 2 + 6} textAnchor="middle" dominantBaseline="middle"
                              className="map-text-muted" style={{ fontSize: 11.5 }}>
                          {b.size.toLocaleString("en-US")} papers
                        </text>
                      ) : null}
                    </g>
                  );
                })
              : null}
            {level.kind === "areas" && searchCounts
              ? bubbles.map((b) => {
                  const n = searchCounts.get(b.id);
                  if (!n) return null;
                  const x = sx(b.x) + b.r * t.k * 0.72;
                  const y = sy(b.y) - b.r * t.k * 0.72;
                  return (
                    <g key={`n-${b.id}`}>
                      <circle cx={x} cy={y} r={11} fill={MARK} stroke="var(--paper)" strokeWidth={2} />
                      <text x={x} y={y + 0.5} textAnchor="middle" dominantBaseline="middle" style={{ fontSize: 11, fontWeight: 700 }} fill="#13202c">
                        {n}
                      </text>
                    </g>
                  );
                })
              : null}
            {level.kind === "area"
              ? dotLabels.map((l) => (
                  <text key={l.key} x={l.x} y={l.y} textAnchor={l.anchor} dominantBaseline="middle"
                        className={l.key === hoverPaper ? "map-text map-text-strong" : "map-text"} style={{ fontSize: 12.5 }}>
                    {l.text}
                  </text>
                ))
              : null}
            {level.kind === "paper"
              ? egoLabels.map((l) => (
                  <text key={l.key} x={l.x} y={l.y} textAnchor={l.anchor} dominantBaseline="middle"
                        className={l.key === hoverPaper ? "map-text map-text-strong" : "map-text"} style={{ fontSize: 12.5 }}>
                    {l.text}
                  </text>
                ))
              : null}
            {level.kind === "paper" && egoRoot ? (
              <text x={sx(0)} y={sy(0) + 30} textAnchor="middle" className="map-text map-text-strong"
                    style={{ fontFamily: SERIF, fontSize: 16 }}>
                {truncate(egoRoot.title, Math.max(40, Math.floor((2 * 150 * t.k * 0.95) / (16 * 0.48))))}
              </text>
            ) : null}
          </g>
        </svg>
      ) : null}

      {tip ? (
        <div className="map-tip pointer-events-none" style={{ transform: `translate(${tip.x}px, ${tip.y - 12}px) translate(-50%, -100%)` }}>
          <div className="t">{tip.title}</div>
          <div className="m">{tip.meta}</div>
        </div>
      ) : null}
    </div>
  );
}
