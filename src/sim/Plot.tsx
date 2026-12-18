// One plot of curves over time or frequency: a single axis, thin lines, a hairline
// that follows the pointer with a readout of every curve, zoom by wheel or by
// dragging a range. Curves of another unit go into another plot below this one.
import { useEffect, useMemo, useRef, useState } from 'react';
import { si } from './format';

export interface Curve {
  /** What it is called in the project: a net name or "I:R1". */
  id: string;
  label: string;
  color: string;
  y: ArrayLike<number>;
}

export interface PlotProps {
  x: ArrayLike<number>;
  curves: Curve[];
  /** Unit of the curves: V, A, dB or °. */
  unit: string;
  /** Unit along the bottom: s or Hz. */
  xUnit: string;
  /** Frequency axes go by decades. */
  log?: boolean;
  /** The part in view. */
  range: [number, number];
  /** All there is. */
  full: [number, number];
  hover: number | null;
  pinned: number | null;
  onHover(x: number | null): void;
  onPin(x: number | null): void;
  onRange(r: [number, number] | null): void;
  /** Write the scale along the bottom: only the lowest plot of a stack does. */
  bottom: boolean;
  title: string;
}

const LEFT = 58, RIGHT = 92, TOP = 18;

/** Index of the last entry that is not after x. */
export function indexAt(x: ArrayLike<number>, v: number): number {
  let lo = 0, hi = x.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (x[mid] <= v) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Value of a curve at a moment between two of its points. */
export function valueAt(x: ArrayLike<number>, y: ArrayLike<number>, v: number): number {
  if (!x.length) return NaN;
  const i = indexAt(x, v);
  if (i >= x.length - 1 || v <= x[i]) return y[i];
  return y[i] + ((y[i + 1] - y[i]) * (v - x[i])) / (x[i + 1] - x[i]);
}

/** Round steps for a scale: about `count` of them between lo and hi. */
export function ticks(lo: number, hi: number, count: number): { at: number[]; step: number } {
  const raw = (hi - lo) / Math.max(1, count), p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].find((k) => k * p >= raw)! * p;
  const at: number[] = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) at.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return { at, step };
}

const PREFIX: [number, string][] = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
/** One prefix for a whole scale, so that its numbers can be compared at a glance. */
function scaleOf(most: number, unit: string): { f: number; name: string } {
  if (unit === 'dB' || unit === '°') return { f: 1, name: unit };
  const [f, p] = PREFIX.find(([s]) => most >= s * 0.9999) ?? PREFIX[PREFIX.length - 1];
  return { f, name: `${p}${unit}` };
}
const digitsFor = (step: number, f: number): number => Math.max(0, Math.min(6, -Math.floor(Math.log10(step / f) + 1e-9)));

export function Plot({ x, curves, unit, xUnit, log, range, full, hover, pinned, onHover, onPin, onRange, bottom, title }: PlotProps) {
  const wrap = useRef<HTMLDivElement>(null), svg = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ w: 600, h: 200 });
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const measure = (): void => setSize({ w: Math.max(240, el.clientWidth), h: Math.max(90, el.clientHeight) });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const BOTTOM = bottom ? 24 : 8;
  const pw = size.w - LEFT - RIGHT, ph = size.h - TOP - BOTTOM;
  const u = (v: number): number => (log ? Math.log10(v) : v);
  const [a, b] = [u(range[0]), u(range[1])];
  const px = (v: number): number => LEFT + ((u(v) - a) / (b - a)) * pw;
  const xAt = (clientX: number): number => {
    const r = svg.current!.getBoundingClientRect(), t = a + (Math.min(Math.max(clientX - r.left - LEFT, 0), pw) / pw) * (b - a);
    return log ? 10 ** t : t;
  };

  // What is in view, and the scale it needs.
  const drawn = useMemo(() => {
    const i0 = Math.max(0, indexAt(x, range[0])), i1 = Math.min(x.length - 1, indexAt(x, range[1]) + 1);
    let lo = Infinity, hi = -Infinity;
    for (const c of curves) {
      for (let i = i0; i <= i1; i++) {
        const v = c.y[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    if (!(lo <= hi)) [lo, hi] = [0, 1];
    // A flat line is shown as one: room of a thousandth of its height, or a millivolt, around it.
    const least = Math.max(Math.abs(hi), Math.abs(lo)) * 1e-3 || 1e-3;
    if (hi - lo < least) [lo, hi] = [(lo + hi) / 2 - least, (lo + hi) / 2 + least];
    const pad = (hi - lo) * 0.08;
    const t = ticks(lo - pad, hi + pad, Math.max(2, Math.floor(ph / 34)));
    const y0 = Math.min(lo - pad, t.at[0] ?? lo), y1 = Math.max(hi + pad, t.at[t.at.length - 1] ?? hi);
    const py = (v: number): number => TOP + (1 - (v - y0) / (y1 - y0)) * ph;
    const cols = Math.max(1, Math.floor(pw));
    const paths = curves.map((c) => {
      const d: string[] = [];
      let ink = 0, last = NaN;
      const put = (xv: number, yv: number): void => {
        const y = py(yv);
        if (d.length) ink += Math.abs(y - last);
        last = y;
        d.push(`${d.length ? 'L' : 'M'}${px(xv).toFixed(1)} ${y.toFixed(1)}`);
      };
      if (i1 - i0 <= cols * 3) for (let i = i0; i <= i1; i++) put(x[i], c.y[i]);
      else {
        // More points than pixels: per column the first, the least, the greatest and the last, so that no peak is lost.
        let i = i0;
        for (let col = 0; col < cols && i <= i1; col++) {
          const end = log ? 10 ** (a + ((col + 1) / cols) * (b - a)) : a + ((col + 1) / cols) * (b - a);
          const first = i;
          let mn = i, mx = i;
          while (i <= i1 && (x[i] <= end || col === cols - 1)) {
            if (c.y[i] < c.y[mn]) mn = i;
            if (c.y[i] > c.y[mx]) mx = i;
            i++;
          }
          if (i === first) continue;
          for (const k of [...new Set([first, Math.min(mn, mx), Math.max(mn, mx), i - 1])]) put(x[k], c.y[k]);
        }
      }
      return { d: d.join(''), ink };
    });
    // What swings so fast that it fills a band goes underneath, or it would hide the others.
    const order = paths.map((_, i) => i).sort((p, q) => paths[q].ink - paths[p].ink);
    const most = Math.max(Math.abs(y0), Math.abs(y1));
    return { paths, order, py, t, y0, y1, scale: scaleOf(most, unit), i1 };
    // px depends on exactly these.
  }, [x, curves, range[0], range[1], pw, ph, log, unit]);
  const { py, t, scale } = drawn;

  const xt = useMemo(() => {
    if (log) {
      const at: number[] = [];
      for (let e = Math.ceil(a - 1e-9); e <= b + 1e-9; e++) at.push(10 ** e);
      return { at, text: (v: number) => si(v, xUnit, 3) };
    }
    const k = ticks(range[0], range[1], Math.max(2, Math.floor(pw / 90))), s = scaleOf(Math.max(Math.abs(range[0]), Math.abs(range[1])), xUnit), dg = digitsFor(k.step, s.f);
    return { at: k.at, text: (v: number) => `${(v / s.f).toFixed(dg)} ${s.name}` };
  }, [range[0], range[1], pw, log, xUnit]);

  // Wheel zooms about the pointer; with Shift it moves along. Registered by hand, or the page would scroll.
  const live = useRef({ range, full, log });
  live.current = { range, full, log };
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const wheel = (e: WheelEvent): void => {
      e.preventDefault();
      const { range, full, log } = live.current, f = (v: number): number => (log ? Math.log10(v) : v), g = (v: number): number => (log ? 10 ** v : v);
      const r = el.getBoundingClientRect(), at = Math.min(Math.max((e.clientX - r.left - LEFT) / (r.width - LEFT - RIGHT), 0), 1);
      let [lo, hi] = [f(range[0]), f(range[1])];
      const [min, max] = [f(full[0]), f(full[1])];
      if (e.shiftKey) {
        const d = ((hi - lo) * e.deltaY) / 600, s = Math.max(min - lo, Math.min(max - hi, d));
        lo += s;
        hi += s;
      } else {
        const k = Math.exp(e.deltaY * 0.0015), mid = lo + at * (hi - lo);
        lo = Math.max(min, mid - (mid - lo) * k);
        hi = Math.min(max, mid + (hi - mid) * k);
        if (hi - lo < (max - min) * 1e-7) return;
      }
      onRangeRef.current(lo <= min && hi >= max ? null : [g(lo), g(hi)]);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  const onRangeRef = useRef(onRange);
  onRangeRef.current = onRange;

  const inPlot = (e: React.PointerEvent): boolean => {
    const r = svg.current!.getBoundingClientRect();
    return e.clientX - r.left >= LEFT && e.clientX - r.left <= LEFT + pw;
  };
  const down = (e: React.PointerEvent): void => {
    if (e.button !== 0 || !inPlot(e)) return;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setDrag({ from: e.clientX, to: e.clientX });
  };
  const move = (e: React.PointerEvent): void => {
    const r = svg.current!.getBoundingClientRect();
    setPointer({ x: e.clientX - r.left, y: e.clientY - r.top });
    if (drag) setDrag({ ...drag, to: e.clientX });
    onHover(xAt(e.clientX));
  };
  const up = (e: React.PointerEvent): void => {
    if (!drag) return;
    setDrag(null);
    if (Math.abs(drag.to - drag.from) < 5) {
      const v = xAt(e.clientX);
      // A click on the mark takes it away again.
      onPin(pinned !== null && Math.abs(px(pinned) - px(v)) < 6 ? null : v);
    } else {
      const [p, q] = [xAt(Math.min(drag.from, drag.to)), xAt(Math.max(drag.from, drag.to))];
      if (q > p) onRange([p, q]);
    }
  };
  const key = (e: React.KeyboardEvent): void => {
    const at = hover ?? pinned ?? (log ? 10 ** ((a + b) / 2) : (a + b) / 2), step = (b - a) / 100, to = (d: number): number => (log ? 10 ** Math.min(b, Math.max(a, u(at) + d)) : Math.min(b, Math.max(a, at + d)));
    const zoom = (k: number): void => {
      const mid = u(at), lo = Math.max(u(full[0]), mid - (mid - a) * k), hi = Math.min(u(full[1]), mid + (b - mid) * k);
      onRange(lo <= u(full[0]) && hi >= u(full[1]) ? null : [log ? 10 ** lo : lo, log ? 10 ** hi : hi]);
    };
    if (e.key === 'ArrowLeft') onHover(to(-step * (e.shiftKey ? 10 : 1)));
    else if (e.key === 'ArrowRight') onHover(to(step * (e.shiftKey ? 10 : 1)));
    else if (e.key === 'Enter' || e.key === ' ') onPin(at);
    else if (e.key === '+' || e.key === '=') zoom(0.5);
    else if (e.key === '-') zoom(2);
    else if (e.key === 'Home' || e.key === '0') onRange(null);
    else if (e.key === 'Escape') onPin(null);
    else return;
    e.preventDefault();
  };

  const mark = hover ?? pinned;
  const shown = mark !== null && mark >= range[0] && mark <= range[1] ? mark : null;
  const read = (c: Curve, at: number): number => valueAt(x, c.y, at);
  const say = (v: number): string => (unit === 'dB' || unit === '°' ? `${Number(v.toFixed(unit === 'dB' ? 2 : 1))} ${unit}` : si(v, unit, 4));
  // Names at the right end of the lines, where they do not run into each other.
  const ends = curves.map((c, i) => ({ c, i, y: py(read(c, Math.min(range[1], x[x.length - 1] ?? range[1]))) })).sort((p, q) => p.y - q.y);
  const named = ends.filter((e, k) => (k === 0 || e.y - ends[k - 1].y >= 13) && (k === ends.length - 1 || ends[k + 1].y - e.y >= 13));
  const dg = digitsFor(t.step, scale.f);

  return (
    <div className="plot" ref={wrap}>
      <svg
        ref={svg} width={size.w} height={size.h} tabIndex={0} role="img"
        aria-label={`${title}: ${curves.map((c) => c.label).join(', ')}. Arrow keys move the hairline, plus and minus zoom, Home shows everything.`}
        onPointerDown={down} onPointerMove={move} onPointerUp={up}
        onPointerLeave={() => { setPointer(null); onHover(null); }}
        onDoubleClick={() => onRange(null)} onKeyDown={key}
      >
        <text className="plot-unit" x={LEFT - 8} y={11} textAnchor="end">{scale.name}</text>
        <text className="plot-title" x={LEFT} y={11}>{title}</text>
        {t.at.map((v) => (
          <g key={v}>
            <line className={`plot-grid${v === 0 ? ' zero' : ''}`} x1={LEFT} x2={LEFT + pw} y1={py(v)} y2={py(v)} />
            <text className="plot-tick" x={LEFT - 8} y={py(v)} textAnchor="end" dominantBaseline="central">{(v / scale.f).toFixed(dg)}</text>
          </g>
        ))}
        {xt.at.map((v) => (
          <g key={v}>
            <line className="plot-grid" x1={px(v)} x2={px(v)} y1={TOP} y2={TOP + ph} />
            {bottom && <text className="plot-tick" x={px(v)} y={TOP + ph + 15} textAnchor="middle">{xt.text(v)}</text>}
          </g>
        ))}
        <clipPath id={`clip-${title.replace(/\W/g, '')}`}><rect x={LEFT} y={TOP - 2} width={pw} height={ph + 4} /></clipPath>
        <g clipPath={`url(#clip-${title.replace(/\W/g, '')})`}>
          {drawn.order.map((i) => curves[i] && <path key={curves[i].id} className="plot-line" d={drawn.paths[i].d} stroke={curves[i].color} />)}
        </g>
        {named.map(({ c, y }) => (
          <g key={c.id}>
            <circle cx={LEFT + pw + 9} cy={y} r={3} fill={c.color} />
            <text className="plot-name" x={LEFT + pw + 16} y={y} dominantBaseline="central">{c.label.length > 11 ? `${c.label.slice(0, 10)}…` : c.label}</text>
          </g>
        ))}
        {pinned !== null && pinned >= range[0] && pinned <= range[1] && <line className="plot-pin" x1={px(pinned)} x2={px(pinned)} y1={TOP} y2={TOP + ph} />}
        {shown !== null && (
          <g pointerEvents="none">
            <line className="plot-hair" x1={px(shown)} x2={px(shown)} y1={TOP} y2={TOP + ph} />
            {curves.map((c) => <circle key={c.id} className="plot-dot" cx={px(shown)} cy={py(read(c, shown))} r={4} fill={c.color} />)}
          </g>
        )}
        {drag && Math.abs(drag.to - drag.from) >= 5 && (() => {
          const r = svg.current!.getBoundingClientRect(), p = Math.max(LEFT, Math.min(drag.from, drag.to) - r.left), q = Math.min(LEFT + pw, Math.max(drag.from, drag.to) - r.left);
          return <rect className="plot-select" x={p} y={TOP} width={Math.max(0, q - p)} height={ph} />;
        })()}
      </svg>
      {hover !== null && pointer && shown !== null && (
        <div className="plot-tip" style={pointer.x > size.w / 2 ? { right: size.w - pointer.x + 14, top: TOP + 4 } : { left: pointer.x + 14, top: TOP + 4 }}>
          <div className="plot-tip-at">{si(shown, xUnit, 4)}</div>
          {curves.map((c) => (
            <div key={c.id} className="plot-tip-row">
              <span className="plot-key" style={{ background: c.color }} />
              <strong>{say(read(c, shown))}</strong>
              <span>{c.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
