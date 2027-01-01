/**
 * Layouts for the map levels, all in a "world" coordinate space that the pan/zoom transform maps to the screen:
 *
 * 1. areas – one bubble per research area, sized by papers, pushed apart so none overlap (a Dorling-style
 *            relaxation that keeps each bubble near its area's place in the 2D projection);
 * 2. area  – one area's papers at their projected positions;
 * 3. topic – a topic's papers packed by sub-topic, most cited in the middle of each group;
 * 4. paper – one paper in the centre, what it builds on to the left and what builds on it to the right.
 *
 * Text is never scaled with zoom; labels are placed in screen space with a greedy collision pass that flips a label
 * to the other side of its dot (or drops it) instead of letting it overlap or run off the edge.
 */
import type { MapArea, MapGroup, MapPaper } from "@/lib/types";
import { type Layer, RELATIONS, type Relation } from "./layers";

export interface Transform {
  k: number;
  x: number;
  y: number;
}

export const WORLD = 1000;

export interface Bubble {
  id: number;
  name: string;
  color: string;
  size: number;
  x: number;
  y: number;
  r: number;
}

interface Placed {
  x: number;
  y: number;
  r: number;
  ox: number;
  oy: number;
}

/** Push circles apart until none overlap, each staying as near its own place as it can. Deterministic. */
function relax(nodes: Placed[], gap: number) {
  for (let it = 0; it < 420; it++) {
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d = Math.hypot(dx, dy);
        const min = a.r + b.r + gap;
        if (d >= min) continue;
        if (d < 1e-6) {
          dx = Math.cos(i + j);
          dy = Math.sin(i + j);
          d = 1;
        }
        const push = min - d;
        const wa = b.r / (a.r + b.r);
        a.x -= (dx / d) * push * wa;
        a.y -= (dy / d) * push * wa;
        b.x += (dx / d) * push * (1 - wa);
        b.y += (dy / d) * push * (1 - wa);
      }
    }
    if (it < 300)
      for (const n of nodes) {
        n.x += (n.ox - n.x) * 0.012;
        n.y += (n.oy - n.y) * 0.012;
      }
  }
}

/** Non-overlapping area bubbles. Deterministic: same input, same picture. */
export function layoutAreas(src: MapArea[]): Bubble[] {
  if (!src.length) return [];
  const xs = src.map((a) => a.x);
  const ys = src.map((a) => a.y);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const span = Math.max(x1 - x0, y1 - y0) || 1;
  const sx = (v: number) => ((v - x0) / span) * WORLD;
  const sy = (v: number) => ((v - y0) / span) * WORLD;
  const maxSize = Math.max(...src.map((a) => a.size), 1);
  const w = ((x1 - x0) / span) * WORLD || WORLD;
  const h = ((y1 - y0) / span) * WORLD || WORLD;
  // Bubbles cover about a third of the projection's footprint: dense enough to read as a map, sparse enough to separate.
  const unit = Math.sqrt((0.5 * w * h) / (Math.PI * src.reduce((s, a) => s + a.size / maxSize, 0)));
  const nodes = src.map((a) => {
    const x = sx(a.x);
    const y = sy(a.y);
    return { id: a.id, name: a.name, color: a.color, size: a.size, x, y, ox: x, oy: y,
             r: Math.max(13, unit * Math.sqrt(a.size / maxSize)) };
  });
  relax(nodes, 5);
  return nodes.map(({ id, name, color, size, x, y, r }) => ({ id, name, color, size, x, y, r }));
}

export interface Dot {
  id: string;
  title: string;
  x: number;
  y: number;
  r: number; // screen pixels
  ci: number;
  year: string;
  authors: string;
  color: string;
}

function toDot(p: MapPaper, x: number, y: number, color: string, logMax: number): Dot {
  return { id: p.id, title: p.t, x, y, r: 3 + 6 * Math.sqrt(Math.log1p(p.ci) / logMax), ci: p.ci, year: p.d.slice(0, 4),
           authors: p.au.replace(/; /g, ", "), color };
}

const logMaxOf = (papers: MapPaper[]) => Math.log1p(Math.max(...papers.map((p) => p.ci), 1));

function quantiles(v: number[]): (x: number) => number {
  const sorted = [...v].sort((m, n) => m - n);
  return (x: number) => {
    let lo = 0;
    let hi = sorted.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return sorted.length > 1 ? lo / (sorted.length - 1) : 0.5;
  };
}

/**
 * One area's papers, scaled into the world box. The projection packs most papers into a tight clump with a few far
 * outliers, so each axis blends the raw position with its rank (spreading clumps while keeping order) and the
 * outer 2% on each side is pulled in to the edge.
 */
export function layoutAreaPapers(top: MapPaper[], color: string): Dot[] {
  if (!top.length) return [];
  const q = (v: number[], f: number) => [...v].sort((m, n) => m - n)[Math.round(f * (v.length - 1))];
  const xs = top.map((p) => p.x);
  const ys = top.map((p) => p.y);
  const [x0, x1, y0, y1] = [q(xs, 0.02), q(xs, 0.98), q(ys, 0.02), q(ys, 0.98)];
  const rx = quantiles(xs);
  const ry = quantiles(ys);
  const clamp = (v: number) => Math.max(-0.04, Math.min(1.04, v));
  const ax = (v: number) => 0.5 * clamp((v - x0) / (x1 - x0 || 1)) + 0.5 * rx(v);
  const ay = (v: number) => 0.5 * clamp((v - y0) / (y1 - y0 || 1)) + 0.5 * ry(v);
  const logMax = logMaxOf(top);
  return top.map((p) => toDot(p, ax(p.x) * WORLD, ay(p.y) * WORLD * 0.72, color, logMax));
}

export interface GroupShape {
  id: number;
  name: string;
  color: string;
  size: number;
  x: number;
  y: number;
  r: number;
}

/** A topic's papers, packed in a spiral per sub-topic (most cited in the middle). Dots keep the papers' order. */
export function layoutTopic(papers: MapPaper[], groups: MapGroup[]): { dots: Dot[]; groups: GroupShape[] } {
  const STEP = 15;
  const members = groups.map((g) => papers.map((p, i) => ({ p, i })).filter(({ p }) => p.g === g.id).sort((a, b) => b.p.ci - a.p.ci));
  const shown = groups.map((g, k) => ({ g, m: members[k] })).filter(({ m }) => m.length);
  if (!shown.length) return { dots: [], groups: [] };
  const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;
  const cx = shown.map(({ m }) => mean(m.map(({ p }) => p.x)));
  const cy = shown.map(({ m }) => mean(m.map(({ p }) => p.y)));
  const radius = shown.map(({ m }) => STEP * Math.sqrt(m.length) + 16);
  const area = radius.reduce((s, r) => s + Math.PI * r * r, 0);
  const side = Math.sqrt(area * 1.7);
  const at = (v: number, all: number[]) => (v - Math.min(...all)) / (Math.max(...all) - Math.min(...all) || 1);
  const nodes = shown.map((_, k) => {
    const x = at(cx[k], cx) * side * 1.25;
    const y = at(cy[k], cy) * side * 0.7;
    return { x, y, r: radius[k], ox: x, oy: y };
  });
  relax(nodes, 34);
  const logMax = logMaxOf(papers);
  const dots: Dot[] = new Array(papers.length);
  shown.forEach(({ g, m }, k) =>
    m.forEach(({ p, i }, n) => {
      const d = STEP * Math.sqrt(n + 0.4);
      const a = n * 2.399963; // golden angle: an even spiral
      dots[i] = toDot(p, nodes[k].x + d * Math.cos(a), nodes[k].y + d * Math.sin(a), g.color, logMax);
    }),
  );
  return { dots: dots.filter(Boolean), groups: shown.map(({ g, m }, k) => ({ id: g.id, name: g.name, color: g.color, size: m.length, x: nodes[k].x, y: nodes[k].y, r: nodes[k].r })) };
}

export interface EgoNode extends Dot {
  side: "left" | "right";
  relation: Relation;
  value: number;
  also: Relation[]; // further relations to the same paper
}
export interface EgoGroup {
  relation: Relation;
  side: "left" | "right";
  x: number;
  y: number;
  n: number;
}

const ROW = 34;
const SIDE: Record<Relation, "left" | "right"> = { cites: "left", shared: "left", cited_by: "right", similar: "right" };

/**
 * The selected paper at the origin. Left: what it cites, then papers sharing its references. Right: what cites it,
 * then the closest in meaning. A paper with several relations is drawn once, under the first. On narrow screens all
 * groups stack below the paper so titles have room.
 */
export function layoutEgo(papers: MapPaper[], relations: Record<string, number[][]>, on: Record<Layer, boolean>,
  color: (area: number) => string, narrow: boolean): { nodes: EgoNode[]; groups: EgoGroup[] } {
  const visible = RELATIONS.filter((r) => on[r === "cited_by" ? "cites" : r]);
  const all = new Map<number, Relation[]>();
  for (const rel of visible) for (const [i] of relations[rel] ?? []) all.set(i, [...(all.get(i) ?? []), rel]);
  const logMax = logMaxOf(papers);
  const cap = narrow ? 5 : visible.length <= 2 ? 12 : 8;
  const columns: Record<"left" | "right", { rel: Relation; items: [number, number][] }[]> = { left: [], right: [] };
  for (const rel of visible) {
    const items = (relations[rel] ?? []).filter(([i]) => all.get(i)![0] === rel).slice(0, cap) as [number, number][];
    if (items.length) columns[narrow ? "right" : SIDE[rel]].push({ rel, items });
  }
  const nodes: EgoNode[] = [];
  const groups: EgoGroup[] = [];
  for (const side of ["left", "right"] as const) {
    const col = columns[side];
    const rows = col.reduce((s, g) => s + g.items.length + 1.6, -0.6);
    let y = narrow ? 70 : (-rows * ROW) / 2 + ROW / 2;
    for (const g of col) {
      const sign = side === "right" ? 1 : -1;
      groups.push({ relation: g.rel, side, x: narrow ? 34 : sign * 190, y, n: g.items.length });
      y += ROW * 0.9;
      for (const [i, value] of g.items) {
        const p = papers[i];
        nodes.push({ ...toDot(p, narrow ? 34 : sign * 190, y, color(p.c), logMax), side, relation: g.rel, value,
                     also: all.get(i)!.filter((r) => r !== g.rel) });
        y += ROW;
      }
      y += ROW * 0.7;
    }
  }
  return { nodes, groups };
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------
export interface LabelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const AVG_CHAR = 0.56; // average glyph width as a share of font size (UI sans)

export function textWidth(text: string, size: number, serif = false): number {
  return text.length * size * (serif ? 0.5 : AVG_CHAR);
}

/** Wrap a name into lines of at most `max` characters (at most `lines` lines; the last one may run longer). */
export function wrapName(name: string, max: number, lines = 3): string[] {
  const words = name.split(" ");
  const out: string[] = [];
  let cur = "";
  for (const w of words) {
    if (!cur) cur = w;
    else if ((cur + " " + w).length <= max || out.length === lines - 1) cur += " " + w;
    else {
      out.push(cur);
      cur = w;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export function overlaps(b: LabelBox, placed: LabelBox[]): boolean {
  return placed.some((p) => b.x0 < p.x1 && b.x1 > p.x0 && b.y0 < p.y1 && b.y1 > p.y0);
}

export interface PlacedLabel {
  key: string;
  x: number;
  y: number;
  text: string;
  anchor: "start" | "end";
}

/**
 * Greedy label placement for dots: try right of the dot, then left; skip if both collide or leave the viewport.
 * ``items`` must already be in priority order.
 */
export function placeDotLabels(items: { key: string; sx: number; sy: number; r: number; text: string; force?: boolean }[],
  width: number, height: number, size: number, placed: LabelBox[], max: number): PlacedLabel[] {
  const out: PlacedLabel[] = [];
  for (const it of items) {
    if (out.length >= max && !it.force) break;
    if (it.sx < -20 || it.sy < -10 || it.sx > width + 20 || it.sy > height + 10) continue;
    const w = textWidth(it.text, size);
    const h = size + 6;
    const right: LabelBox = { x0: it.sx + it.r + 4, y0: it.sy - h / 2, x1: it.sx + it.r + 8 + w, y1: it.sy + h / 2 };
    const left: LabelBox = { x0: it.sx - it.r - 8 - w, y0: it.sy - h / 2, x1: it.sx - it.r - 4, y1: it.sy + h / 2 };
    const fitsR = right.x1 <= width - 6;
    const fitsL = left.x0 >= 6;
    const pick = fitsR && !overlaps(right, placed) ? "r" : fitsL && !overlaps(left, placed) ? "l" : it.force ? (fitsR ? "r" : "l") : null;
    if (!pick) continue;
    const box = pick === "r" ? right : left;
    placed.push(box);
    out.push({ key: it.key, x: pick === "r" ? it.sx + it.r + 6 : it.sx - it.r - 6, y: it.sy, text: it.text,
               anchor: pick === "r" ? "start" : "end" });
  }
  return out;
}

/** Split an area name into at most two balanced lines (prefers breaking at "&" or a comma). */
export function twoLines(name: string): string[] {
  if (name.length <= 16) return [name];
  const words = name.split(" ");
  let best: string[] = [name];
  let bestDiff = Infinity;
  for (let k = 1; k < words.length; k++) {
    const a = words.slice(0, k).join(" ");
    const b = words.slice(k).join(" ");
    const diff = Math.abs(a.length - b.length) - (a.endsWith(",") || b.startsWith("&") ? 3 : 0);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = [a, b];
    }
  }
  return best;
}

/** Fit a world bounding box into the viewport with padding. */
export function fitTransform(bbox: [number, number, number, number], width: number, height: number,
  pad = 48, bottom = 0): Transform {
  const [x0, y0, x1, y1] = bbox;
  const bw = Math.max(1, x1 - x0);
  const bh = Math.max(1, y1 - y0);
  const k = Math.max(0.05, Math.min((width - 2 * pad) / bw, (height - 2 * pad - bottom) / bh, 6));
  return { k, x: width / 2 - ((x0 + x1) / 2) * k, y: (height - bottom) / 2 - ((y0 + y1) / 2) * k };
}
