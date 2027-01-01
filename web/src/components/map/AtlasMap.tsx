"use client";

/**
 * The research map, drawn in SVG. Each level answers one question:
 *   areas – which research areas exist, how big they are and which are linked (non-overlapping bubbles);
 *   area  – which papers make up one area and how they build on each other;
 *   topic – the same for one topic's papers, grouped by sub-topic;
 *   paper – what one paper builds on, what builds on it and what is closest to it (every title readable).
 * Shapes are drawn in world coordinates under one pan/zoom transform; all text is placed in screen space so it stays
 * crisp, never scales, and never runs off the edge.
 */
import { plural } from "@/lib/format";
import { memo, useEffect, useMemo, useRef } from "react";
import {
  type Bubble,
  type Dot,
  type EgoGroup,
  type EgoNode,
  fitTransform,
  type GroupShape,
  type LabelBox,
  placeDotLabels,
  truncate,
  textWidth,
  twoLines,
  wrapName,
} from "./layout";
import { type Layer, LAYERS, RELATION_TITLE, relationText, styleOf } from "./layers";
import { usePanZoom } from "./usePanZoom";

export type Level = { kind: "areas" } | { kind: "area"; id: number } | { kind: "topic"; key: string } | { kind: "paper"; id: string };
/** [paper id, paper id, value]; for citations the first paper cites the second. */
export type DotLink = [string, string, number];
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
  level: Level;
  bubbles: Bubble[];
  areaLinks: Record<Layer, number[][]>; // [area, area, strength 0..1]
  dots: Dot[];
  links: Record<Layer, DotLink[]>;
  groups: GroupShape[];
  layers: Record<Layer, boolean>;
  ego: { nodes: EgoNode[]; groups: EgoGroup[] };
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

function relatedAreas(links: number[][], id: number, n = 6): number[] {
  return links
    .filter(([a, b]) => a === id || b === id)
    .sort((x, y) => y[2] - x[2])
    .slice(0, n)
    .map(([a, b]) => (a === id ? b : a));
}

/** All links of one layer as a single path: thousands of lines stay one element, redrawn only when they change. */
const LinkPath = memo(function LinkPath({ d, layer, opacity, width = 1 }: { d: string; layer: Layer; opacity: number; width?: number }) {
  const st = LAYERS.find((l) => l.id === layer)!;
  return <path d={d} fill="none" stroke={st.color} strokeOpacity={opacity} strokeWidth={width} strokeDasharray={st.dash}
               vectorEffect="non-scaling-stroke" className="pointer-events-none" />;
});

/** An open arrowhead just outside the circle of radius ``r`` at the end of a line. */
function arrow(x1: number, y1: number, x2: number, y2: number, r: number, size: number): string {
  const d = Math.hypot(x2 - x1, y2 - y1) || 1;
  const [ux, uy] = [(x2 - x1) / d, (y2 - y1) / d];
  const [tx, ty] = [x2 - ux * r, y2 - uy * r];
  const [bx, by] = [tx - ux * size, ty - uy * size];
  const w = size * 0.55;
  return `M${bx - uy * w} ${by + ux * w}L${tx} ${ty}L${bx + uy * w} ${by - ux * w}`;
}

/** Height kept free at the bottom for the layer switches. */
const LEGEND_H = 44;

export default function AtlasMap(props: Props) {
  const { level, bubbles, dots, links, groups, layers, ego, egoRoot, hover, onHover, searchCounts, searchIds } = props;
  const flat = level.kind === "area" || level.kind === "topic"; // levels that draw papers as dots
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
    if (level.kind === "topic" && groups.length)
      return [Math.min(...groups.map((g) => g.x - g.r)), Math.min(...groups.map((g) => g.y - g.r - 26)),
              Math.max(...groups.map((g) => g.x + g.r)), Math.max(...groups.map((g) => g.y + g.r))];
    if (flat) {
      if (!dots.length) return null;
      return [Math.min(...dots.map((d) => d.x)), Math.min(...dots.map((d) => d.y)),
              Math.max(...dots.map((d) => d.x)), Math.max(...dots.map((d) => d.y))];
    }
    if (!ego.nodes.length) return [-200, -120, 200, 120];
    const ys = ego.nodes.map((e) => e.y);
    if (width < 640) return [-30, -40, 360, Math.max(...ys) + 24];
    // Leave room for the titles on both sides.
    const has = (side: "left" | "right") => ego.nodes.some((e) => e.side === side);
    return [has("left") ? -560 : -150, Math.min(...ys, -60) - 60, has("right") ? 560 : 150, Math.max(...ys, 60) + 50];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level.kind, bubbles, dots, groups, ego, width < 640]);
  const levelKey = level.kind === "areas" ? "areas" : level.kind === "topic" ? `topic:${level.key}` : `${level.kind}:${level.id}`;
  const fitRef = useRef(1);
  const pad = level.kind === "area" && width > 640 ? 70 : width > 640 ? 36 : level.kind === "topic" ? 44 : 18;
  useEffect(() => {
    if (!contentBox || !width || !height) return;
    const target = fitTransform(contentBox, width, height, pad, LEGEND_H);
    fitRef.current = target.k;
    setLimits(target.k * 0.4, target.k * 10);
    animateTo(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [levelKey, contentBox, width, height]);

  useEffect(() => {
    const c = props.zoomCmd;
    if (!c || !width) return;
    if (c.kind === "fit" && contentBox) animateTo(fitTransform(contentBox, width, height, pad, LEGEND_H));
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
    () => (hoverArea !== null ? new Set(LAYERS.flatMap((l) => (layers[l.id] ? relatedAreas(props.areaLinks[l.id], hoverArea) : []))) : null),
    [hoverArea, props.areaLinks, layers],
  );
  const byId = useMemo(() => new Map(bubbles.map((b) => [b.id, b])), [bubbles]);
  // Only the strongest links are drawn all the time; hovering an area shows its own.
  const areaPaths = useMemo(() => {
    const line = ([a, b]: number[]) => {
      const p = byId.get(a);
      const q = byId.get(b);
      if (!p || !q) return "";
      const d = Math.hypot(q.x - p.x, q.y - p.y) || 1;
      const [ux, uy] = [(q.x - p.x) / d, (q.y - p.y) / d];
      return `M${p.x + ux * p.r} ${p.y + uy * p.r}L${q.x - ux * q.r} ${q.y - uy * q.r}`;
    };
    return LAYERS.filter((l) => layers[l.id]).map((l) => {
      const strong = [...props.areaLinks[l.id]].sort((x, y) => y[2] - x[2]);
      return {
        id: l.id,
        base: strong.slice(0, Math.ceil(bubbles.length * 1.3)).map(line).join(""),
        own: hoverArea === null ? "" : strong.filter(([a, b]) => a === hoverArea || b === hoverArea).slice(0, 6).map(line).join(""),
      };
    });
  }, [bubbles, byId, props.areaLinks, layers, hoverArea]);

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
  // Level 2: papers as dots, for one area or one topic
  // ======================================================================================================
  const hoverPaper = hover?.kind === "paper" ? hover.id : null;
  const dotById = useMemo(() => new Map(dots.map((d) => [d.id, d])), [dots]);
  const zoomStep = Math.pow(2, Math.round(Math.log2(t.k || 1) * 3) / 3); // arrowheads keep their size without redrawing on every frame
  const dotPaths = useMemo(() => {
    if (!flat) return [];
    return LAYERS.filter((l) => layers[l.id]).map((l) => {
      const base: string[] = [];
      const own: string[] = [];
      for (const [a, b] of links[l.id]) {
        const p = dotById.get(a);
        const q = dotById.get(b);
        if (!p || !q) continue;
        const mine = a === hoverPaper || b === hoverPaper;
        (mine ? own : base).push(`M${p.x} ${p.y}L${q.x} ${q.y}`);
        if (l.id === "cites") (mine ? own : base).push(arrow(p.x, p.y, q.x, q.y, (q.r + 1.5) / zoomStep, (mine ? 8 : 5) / zoomStep));
      }
      return { id: l.id, base: base.join(""), own: own.join(""), n: links[l.id].length };
    });
  }, [flat, layers, links, dotById, hoverPaper, zoomStep]);
  const linked = useMemo(() => {
    if (!flat || !hoverPaper) return null;
    const out = new Set<string>();
    for (const l of LAYERS)
      if (layers[l.id])
        for (const [a, b] of links[l.id]) {
          if (a === hoverPaper) out.add(b);
          else if (b === hoverPaper) out.add(a);
        }
    return out;
  }, [flat, hoverPaper, links, layers]);
  // Sub-topic names sit above their circle, or below it when that spot is taken; the list names any left out.
  const groupLabels = useMemo(() => {
    const out: { id: number; x: number; y: number; text: string; box: LabelBox }[] = [];
    for (const g of [...groups].sort((a, b) => b.r - a.r)) {
      const text = truncate(g.name, Math.max(18, Math.floor((g.r * 2 * t.k + 60) / 7.5)));
      const w = textWidth(text, 15, true) / 2 + 2;
      const x = Math.max(w + 4, Math.min(width - w - 4, sx(g.x)));
      const spots = [sy(g.y - g.r) - 9, sy(g.y + g.r) + 19].map((y) => ({ y, box: { x0: x - w, x1: x + w, y0: y - 14, y1: y + 5 } }));
      const clear = (b: LabelBox) => !out.some((l) => b.x0 < l.box.x1 && b.x1 > l.box.x0 && b.y0 < l.box.y1 && b.y1 > l.box.y0)
        // Another sub-topic's circle is not a good background either.
        && !groups.some((o) => o !== g && Math.hypot(Math.max(b.x0, Math.min(sx(o.x), b.x1)) - sx(o.x), Math.max(b.y0, Math.min(sy(o.y), b.y1)) - sy(o.y)) < o.r * t.k * 0.8);
      const spot = spots.find((s) => clear(s.box));
      if (spot) out.push({ id: g.id, x, text, ...spot });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, t, width, height]);
  const dotLabels = useMemo(() => {
    if (!flat) return [];
    const prio = (d: Dot) => (d.id === hoverPaper ? 0 : linked?.has(d.id) ? 1 : searchIds?.has(d.id) ? 2 : 3);
    const items = [...dots]
      .sort((a, b) => prio(a) - prio(b) || b.ci - a.ci)
      .map((d) => ({ key: d.id, sx: sx(d.x), sy: sy(d.y), r: d.r, text: truncate(d.title, 58), force: d.id === hoverPaper }));
    const zoomed = t.k / (fitRef.current || 1);
    const room = width > 640 ? 1 : 0.5;
    // Sub-topics sit close together, so paper titles wait until someone zooms in, points or searches.
    const quiet = level.kind === "topic" && zoomed < 1.6 && !searchIds;
    const max = quiet ? (hoverPaper ? 1 : 0) : Math.round(Math.min(40, 12 * Math.max(1, zoomed)) * room);
    // Sub-topic names come first; paper titles may not cover them.
    const placed: LabelBox[] = groupLabels.map((l) => l.box);
    return placeDotLabels(items, width, height, 12.5, placed, max);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flat, dots, groups, t, width, height, hoverPaper, linked, searchIds]);

  // ======================================================================================================
  // Level 3: one paper and its relations
  // ======================================================================================================
  const egoLabels = useMemo(() => {
    if (level.kind !== "paper") return [];
    return ego.nodes.map((n) => {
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
               meta: `${plural(b.size, "paper")}${n ? `, ${n} search matches` : ""}. Select to open.` };
    }
    if (hover.kind === "paper") {
      if (flat) {
        const d = dotById.get(hover.id);
        if (!d) return null;
        return { x: sx(d.x), y: sy(d.y) - d.r, title: d.title,
                 meta: `${d.authors ? `${d.authors}, ` : ""}${d.year}${d.ci ? `, ${plural(d.ci, "citation")}` : ""}. Select to see what it builds on.` };
      }
      if (level.kind === "paper") {
        const n = ego.nodes.find((x) => x.id === hover.id);
        if (!n) return null;
        return { x: sx(n.x), y: sy(n.y) - n.r, title: n.title,
                 meta: `${n.year}${n.ci ? `, ${plural(n.ci, "citation")}` : ""}; ${relationText(n.relation, n.value)}${
                   n.also.map((r) => `; ${r === "similar" || r === "shared" ? `also ${RELATION_TITLE[r].toLowerCase()}` : "also linked by citation"}`).join("")}. Select to move to it.` };
      }
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hover, flat, level.kind, t, bubbles, dotById, ego, searchCounts]);

  const searching = !!searchIds;

  return (
    <div ref={ref} className="map-sheet absolute inset-0 overflow-hidden" onPointerLeave={() => onHover(null)}>
      {width > 0 ? (
        <svg width={width} height={height} className="block select-none" role="presentation">
          {/* ---------------- shapes (world coordinates) ---------------- */}
          <g transform={`translate(${t.x} ${t.y}) scale(${t.k})`}>
            {level.kind === "areas" ? (
              <>
                {areaPaths.map((l) => (
                  <LinkPath key={l.id} d={l.base} layer={l.id} opacity={hoverArea !== null ? 0.08 : 0.28} width={1.3} />
                ))}
                {areaPaths.map((l) => (l.own ? <LinkPath key={`o-${l.id}`} d={l.own} layer={l.id} opacity={0.9} width={2.2} /> : null))}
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

            {groups.map((g) => (
              <circle key={g.id} cx={g.x} cy={g.y} r={g.r} style={{ fill: `color-mix(in srgb, ${g.color} 9%, var(--surface))` }}
                      stroke={g.color} strokeOpacity={0.5} strokeWidth={1.2} vectorEffect="non-scaling-stroke" />
            ))}
            {dotPaths.map((l) => (
              <LinkPath key={l.id} d={l.base} layer={l.id} opacity={hoverPaper ? 0.06 : Math.max(0.16, Math.min(0.5, 90 / (l.n + 1)))} />
            ))}
            {dotPaths.map((l) => (l.own ? <LinkPath key={`o-${l.id}`} d={l.own} layer={l.id} opacity={0.95} width={1.8} /> : null))}
            {flat
              ? dots.map((d) => {
                  const isHover = d.id === hoverPaper;
                  const match = searchIds?.has(d.id);
                  const r = (isHover ? d.r + 2.5 : d.r) / t.k;
                  return (
                    <g key={d.id} role="button" tabIndex={0} aria-label={`${d.title}, ${d.year}. See what it builds on.`}
                       className="cursor-pointer outline-none" opacity={isHover || linked?.has(d.id) ? 1 : linked ? 0.3 : searching && !match ? 0.35 : 1}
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
                {ego.nodes.map((n) => {
                  const st = styleOf(n.relation);
                  const own = n.id === hoverPaper;
                  const out = n.relation !== "cited_by"; // drawn from the centre outwards, except papers citing it
                  const end = width < 640 ? n.x - 20 : n.x * 0.55;
                  const d = width < 640 ? `M0 0V${n.y - 8}Q0 ${n.y} 8 ${n.y}L${n.x} ${n.y}` : `M0 0C${n.x * 0.5} 0 ${end} ${n.y} ${n.x} ${n.y}`;
                  return (
                    <g key={`e-${n.id}`} className="pointer-events-none" fill="none" stroke={st.color} strokeOpacity={own ? 1 : hoverPaper ? 0.15 : 0.55}
                       strokeWidth={own ? 2.4 : 1.4}>
                      <path d={d} strokeDasharray={st.dash} vectorEffect="non-scaling-stroke" />
                      {st.id === "cites" && out ? <path d={arrow(0, n.y, n.x, n.y, (n.r + 2) / t.k, 8 / t.k)} vectorEffect="non-scaling-stroke" /> : null}
                    </g>
                  );
                })}
                {ego.nodes.some((n) => n.relation === "cited_by") && width >= 640 ? (
                  <path d={arrow(100, 0, 0, 0, 17 / t.k, 9 / t.k)} fill="none" stroke="var(--pen)" strokeWidth={2} vectorEffect="non-scaling-stroke" />
                ) : null}
                {ego.nodes.map((n) => {
                  const isHover = n.id === hoverPaper;
                  return (
                    <g key={n.id} role="button" tabIndex={0} aria-label={`${n.title}, ${relationText(n.relation, n.value)}. Move to this paper.`}
                       className="cursor-pointer outline-none"
                       onPointerEnter={() => onHover({ kind: "paper", id: n.id })} onFocus={() => onHover({ kind: "paper", id: n.id })}
                       onClick={click(() => props.onOpenPaper(n.id))} onKeyDown={keyOpen(() => props.onOpenPaper(n.id))}>
                      <circle cx={n.x} cy={n.y} r={(isHover ? n.r + 2.5 : n.r) / t.k} fill={n.color}
                              stroke={isHover ? PEN : "var(--paper)"} strokeWidth={isHover ? 2.5 : 1} vectorEffect="non-scaling-stroke" />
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
            {groupLabels.map((l) => (
              <text key={l.id} x={l.x} y={l.y} textAnchor="middle" className="map-text map-text-strong" style={{ fontFamily: SERIF, fontSize: 15 }}>
                {l.text}
              </text>
            ))}
            {flat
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
            {level.kind === "paper"
              ? ego.groups.map((g) => (
                  <text key={g.relation} x={sx(g.x) + (g.side === "right" ? -6 : 6)} y={sy(g.y)} textAnchor={g.side === "right" ? "start" : "end"}
                        dominantBaseline="middle" className="map-text" style={{ fontSize: 13, fontWeight: 700, fill: styleOf(g.relation).color }}>
                    {RELATION_TITLE[g.relation]}
                  </text>
                ))
              : null}
            {level.kind === "paper" && egoRoot && width < 640 ? (
              <text x={sx(0) + 20} y={sy(0)} dominantBaseline="middle" className="map-text map-text-strong" style={{ fontFamily: SERIF, fontSize: 15 }}>
                {truncate(egoRoot.title, Math.max(18, Math.floor((width - sx(0) - 30) / 7.4)))}
              </text>
            ) : null}
            {level.kind === "paper" && egoRoot && width >= 640 ? (
              <text x={sx(0)} y={sy(0) + 30} textAnchor="middle" className="map-text map-text-strong"
                    style={{ fontFamily: SERIF, fontSize: 16 }}>
                {wrapName(truncate(egoRoot.title, 96), Math.max(22, Math.floor((300 * t.k) / 7.6)), 4).map((line, k) => (
                  <tspan key={k} x={sx(0)} dy={k ? 19 : 0}>{line}</tspan>
                ))}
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
