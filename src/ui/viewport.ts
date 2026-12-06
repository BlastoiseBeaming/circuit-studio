// Pan / zoom for the SVG editors. screen = world * k + (x, y).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { BBox } from '../core/geom';

export interface View {
  x: number;
  y: number;
  /** Pixels per millimetre. */
  k: number;
}

const MIN_K = 0.4;
const MAX_K = 600;

export function useViewport(initial: View) {
  const [view, setView] = useState<View>(initial);
  const viewRef = useRef(view);
  viewRef.current = view;
  const svgRef = useRef<SVGSVGElement | null>(null);
  const pan = useRef<{ px: number; py: number; vx: number; vy: number; id: number } | null>(null);

  const toWorld = useCallback((clientX: number, clientY: number) => {
    const el = svgRef.current;
    const v = viewRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    return { x: (clientX - r.left - v.x) / v.k, y: (clientY - r.top - v.y) / v.k };
  }, []);

  const zoomAt = useCallback((clientX: number, clientY: number, factor: number) => {
    const el = svgRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setView((v) => {
      const k = Math.max(MIN_K, Math.min(MAX_K, v.k * factor));
      const sx = clientX - r.left;
      const sy = clientY - r.top;
      const wx = (sx - v.x) / v.k;
      const wy = (sy - v.y) / v.k;
      return { k, x: sx - wx * k, y: sy - wy * k };
    });
  }, []);

  const fit = useCallback((b: BBox, margin = 40) => {
    const el = svgRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    const w = Math.max(b.x2 - b.x1, 1);
    const h = Math.max(b.y2 - b.y1, 1);
    const k = Math.max(MIN_K, Math.min(60, Math.min((r.width - margin * 2) / w, (r.height - margin * 2) / h)));
    setView({ k, x: r.width / 2 - ((b.x1 + b.x2) / 2) * k, y: r.height / 2 - ((b.y1 + b.y2) / 2) * k });
  }, []);

  const centerOn = useCallback((wx: number, wy: number, minK = 0) => {
    const el = svgRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setView((v) => {
      const k = Math.max(v.k, minK);
      return { k, x: r.width / 2 - wx * k, y: r.height / 2 - wy * k };
    });
  }, []);

  // Wheel must be registered as non-passive to stop the page from scrolling.
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || !e.shiftKey) {
        zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0015));
      } else {
        setView((v) => ({ ...v, x: v.x - e.deltaY, y: v.y }));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  /** Call from pointerdown. Returns true when the event started a pan. */
  const panStart = useCallback((e: React.PointerEvent, force = false): boolean => {
    if (!(force || e.button === 1 || e.button === 2)) return false;
    const v = viewRef.current;
    pan.current = { px: e.clientX, py: e.clientY, vx: v.x, vy: v.y, id: e.pointerId };
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    return true;
  }, []);

  const panMove = useCallback((e: React.PointerEvent): boolean => {
    const p = pan.current;
    if (!p) return false;
    setView((v) => ({ ...v, x: p.vx + (e.clientX - p.px), y: p.vy + (e.clientY - p.py) }));
    return true;
  }, []);

  /** Returns how far the pointer travelled, so a right-click without movement can still act as a click. */
  const panEnd = useCallback((e: React.PointerEvent): number | null => {
    const p = pan.current;
    if (!p) return null;
    pan.current = null;
    (e.currentTarget as Element).releasePointerCapture?.(e.pointerId);
    return Math.hypot(e.clientX - p.px, e.clientY - p.py);
  }, []);

  return { view, setView, svgRef, toWorld, zoomAt, fit, centerOn, panStart, panMove, panEnd };
}

let lastDown = { t: 0, x: 0, y: 0, n: 0 };

/**
 * How many times in a row the primary button has been pressed at this spot:
 * 1 for a single press, 2 for a double-click. Pointer events carry no click
 * count of their own (their `detail` is always 0), so it is tracked here.
 * Call once per pointerdown.
 */
export function clickCount(e: { clientX: number; clientY: number; timeStamp: number }): number {
  const close = Math.hypot(e.clientX - lastDown.x, e.clientY - lastDown.y) <= 6;
  const quick = e.timeStamp - lastDown.t <= 450;
  const n = close && quick ? lastDown.n + 1 : 1;
  lastDown = { t: e.timeStamp, x: e.clientX, y: e.clientY, n };
  return n;
}
