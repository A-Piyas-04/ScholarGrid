"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Transform } from "./layout";

/** Wheel, drag and two-finger pan and zoom for an SVG viewport, with eased transitions that respect reduced motion. */
export function usePanZoom(reducedMotion: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [t, setT] = useState<Transform>({ k: 1, x: 0, y: 0 });
  const tRef = useRef(t);
  tRef.current = t;
  const limits = useRef<[number, number]>([0.05, 20]);
  const anim = useRef(0);
  const drag = useRef<{ x: number; y: number; t: Transform; moved: boolean } | null>(null);
  const moved = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ width: e.contentRect.width, height: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const animateTo = useCallback(
    (target: Transform, ms = 420) => {
      cancelAnimationFrame(anim.current);
      if (reducedMotion || ms <= 0) {
        setT(target);
        return;
      }
      const from = tRef.current;
      const start = performance.now();
      const step = (now: number) => {
        const u = Math.min(1, (now - start) / ms);
        const e = 1 - Math.pow(1 - u, 3);
        setT({ k: from.k + (target.k - from.k) * e, x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e });
        if (u < 1) anim.current = requestAnimationFrame(step);
      };
      anim.current = requestAnimationFrame(step);
    },
    [reducedMotion],
  );

  const zoomAt = useCallback((factor: number, cx: number, cy: number, smooth = false) => {
    const cur = tRef.current;
    const k = Math.max(limits.current[0], Math.min(limits.current[1], cur.k * factor));
    const next = { k, x: cx - ((cx - cur.x) / cur.k) * k, y: cy - ((cy - cur.y) / cur.k) * k };
    if (smooth) animateTo(next, 220);
    else setT(next);
  }, [animateTo]);

  // Wheel zoom (non-passive so the page doesn't scroll) and drag to pan.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      cancelAnimationFrame(anim.current);
      const r = el.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * 0.0016), e.clientX - r.left, e.clientY - r.top);
    };
    const fingers = new Map<number, { x: number; y: number }>();
    let pinch: { d: number; x: number; y: number } | null = null;
    const pair = () => {
      const r = el.getBoundingClientRect();
      const [a, b] = [...fingers.values()];
      return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top };
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (fingers.size === 2) {
        pinch = pair();
        drag.current = null;
        moved.current = true;
        return;
      }
      cancelAnimationFrame(anim.current);
      drag.current = { x: e.clientX, y: e.clientY, t: tRef.current, moved: false };
      moved.current = false;
    };
    const onMove = (e: PointerEvent) => {
      if (fingers.has(e.pointerId)) fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch && fingers.size === 2) {
        const now = pair();
        const cur = tRef.current;
        const k = Math.max(limits.current[0], Math.min(limits.current[1], (cur.k * now.d) / pinch.d));
        const next = { k, x: now.x - ((pinch.x - cur.x) / cur.k) * k, y: now.y - ((pinch.y - cur.y) / cur.k) * k };
        tRef.current = next;
        setT(next);
        pinch = now;
        return;
      }
      const d = drag.current;
      if (!d) return;
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      if (!d.moved) el.setPointerCapture(e.pointerId);
      d.moved = true;
      moved.current = true;
      el.style.cursor = "grabbing";
      setT({ k: d.t.k, x: d.t.x + dx, y: d.t.y + dy });
    };
    const onUp = (e: PointerEvent) => {
      fingers.delete(e.pointerId);
      pinch = null;
      drag.current = null;
      el.style.cursor = "";
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      cancelAnimationFrame(anim.current);
    };
  }, [zoomAt]);

  /** True if the last pointer gesture was a drag (so the click that ends it should be ignored). */
  const wasDrag = useCallback(() => moved.current, []);
  const setLimits = useCallback((lo: number, hi: number) => {
    limits.current = [lo, hi];
  }, []);

  return { ref, size, t, animateTo, zoomAt, wasDrag, setLimits };
}
