/**
 * Layouts for the three map levels, all in a "world" coordinate space that the pan/zoom transform maps to the screen:
 *
 * 1. areas  – one bubble per research area, sized by papers, pushed apart so none overlap (a Dorling-style
 *             relaxation that keeps each bubble near its area's place in the 2D projection);
 * 2. area   – one area's most cited papers at their projected positions;
 * 3. paper  – a paper in the centre and its closest papers on two arcs (closer = more similar), so every title fits.
 *
 * Text is never scaled with zoom; labels are placed in screen space with a greedy collision pass that flips a label
 * to the other side of its dot (or drops it) instead of letting it overlap or run off the edge.
 */
import type { Area, Paper } from "./types";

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

/** Non-overlapping area bubbles. Deterministic: same input, same picture. */
export function layoutAreas(areas: Area[]): Bubble[] {
  const src = areas.filter((a) => (a.rc ?? 0) > 0 && a.x != null && a.y != null);
  if (!src.length) return [];
  const xs = src.map((a) => a.x!);
  const ys = src.map((a) => a.y!);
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
    const x = sx(a.x!);
    const y = sy(a.y!);
    return { id: a.id, name: a.name, color: a.color, size: a.size, x, y, ox: x, oy: y,
             r: Math.max(13, unit * Math.sqrt(a.size / maxSize)) };
  });
  const gap = 5;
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
        const push = (min - d) / 2;
        const ux = dx / d;
        const uy = dy / d;
        const wa = b.r / (a.r + b.r);
        const wb = a.r / (a.r + b.r);
        a.x -= ux * push * wa * 2;
        a.y -= uy * push * wa * 2;
        b.x += ux * push * wb * 2;
        b.y += uy * push * wb * 2;
      }
    }
    const pull = it < 300 ? 0.012 : 0;
    for (const n of nodes) {
      n.x += (n.ox - n.x) * pull;
      n.y += (n.oy - n.y) * pull;
    }
  }
  return nodes.map(({ id, name, color, size, x, y, r }) => ({ id, name, color, size, x, y, r }));
}

export interface Dot {
  i: number;
  id: string;
  title: string;
  x: number;
  y: number;
  r: number; // screen pixels
  ci: number;
  year: string;
  color: string;
}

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
export function layoutAreaPapers(papers: Paper[], color: string, cap: number): Dot[] {
  const top = [...papers].sort((a, b) => b.ci - a.ci).slice(0, cap);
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
  const logMax = Math.log1p(Math.max(...top.map((p) => p.ci), 1));
  return top.map((p) => ({
    i: p.i, id: p.id, title: p.t, x: ax(p.x) * WORLD, y: ay(p.y) * WORLD * 0.72,
    r: 3 + 6 * Math.sqrt(Math.log1p(p.ci) / logMax), ci: p.ci, year: p.d.slice(0, 4), color,
  }));
}

export interface EgoNode {
  id: string;
  title: string;
  x: number;
  y: number;
  r: number;
  sim: number;
  side: "left" | "right";
  ci: number;
  year: string;
  color: string;
  inCollection: boolean;
}

/** The selected paper in the centre; neighbours alternate between a right and a left arc, ranked by similarity. */
export function layoutEgo(neighbours: { id: string; title: string; sim: number; ci: number; year: string; color: string;
  inCollection: boolean }[]): EgoNode[] {
  const n = neighbours.length;
  if (!n) return [];
  const sims = neighbours.map((x) => x.sim);
  const hi = Math.max(...sims);
  const lo = Math.min(...sims);
  const right = neighbours.filter((_, k) => k % 2 === 0);
  const left = neighbours.filter((_, k) => k % 2 === 1);
  const logMax = Math.log1p(Math.max(...neighbours.map((x) => x.ci), 1));
  const place = (list: typeof neighbours, side: "left" | "right"): EgoNode[] =>
    list.map((nb, k) => {
      // Two arcs per side (-72°..-18° and 18°..72°) leave the horizontal band free for the centre paper's title.
      const t = list.length === 1 ? 0.25 : k / (list.length - 1);
      const u = t * 108;
      const angle = ((u < 54 ? -72 + u : 18 + (u - 54)) * Math.PI) / 180;
      const closeness = hi === lo ? 0.5 : (nb.sim - lo) / (hi - lo); // 1 = most similar
      const radius = 150 + 170 * (1 - closeness);
      // Height follows rank (even spacing, so titles on one side never collide); distance follows similarity.
      const x = Math.max(70, Math.cos(angle) * radius) * (side === "right" ? 1 : -1);
      const y = Math.sin(angle) * 235;
      return { ...nb, x, y, r: 4 + 6 * Math.sqrt(Math.log1p(nb.ci) / logMax), side };
    });
  return [...place(right, "right"), ...place(left, "left")];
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
  pad = 48): Transform {
  const [x0, y0, x1, y1] = bbox;
  const bw = Math.max(1, x1 - x0);
  const bh = Math.max(1, y1 - y0);
  const k = Math.max(0.05, Math.min((width - 2 * pad) / bw, (height - 2 * pad) / bh, 6));
  return { k, x: width / 2 - ((x0 + x1) / 2) * k, y: height / 2 - ((y0 + y1) / 2) * k };
}
