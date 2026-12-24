// The schematic with the simulation's voltages written on it. Nothing can be
// changed here; a click on a wire or a part shows its curve.
import { memo, useEffect, useMemo, useState } from 'react';
import { getSheet, isGroundNetName } from '../core/build';
import { buildNetlist, junctionDots, sheetPins } from '../core/netlist';
import { doc, ui, useDoc, useStore, useUi } from '../core/store';
import type { Project, Sheet } from '../core/types';
import { findSymbol } from '../library';
import { ComponentView, FrameView, LabelView } from '../schematic/render';
import { componentBBox, hitTest } from '../schematic/schgeom';
import { frameLook, sheetExtent } from '../schematic/frames';
import { useViewport } from '../ui/viewport';
import { statsOf } from './findings';
import { si } from './format';
import { valueAt } from './Plot';
import { colorsOf, currentKey, MOST, probesOf } from './probes';
import { editSim, sim } from './session';

const Drawing = memo(function Drawing({ project, sheet }: { project: Project; sheet: Sheet }) {
  const dots = useMemo(() => junctionDots(project, sheet), [project.symbols, sheet]);
  return (
    <>
      {sheet.frames.map((f) => <FrameView key={f.id} frame={f} look={frameLook(project, sheet, f)} />)}
      {sheet.wires.map((w) => <line key={w.id} className="sch-wire" x1={w.x1} y1={w.y1} x2={w.x2} y2={w.y2} />)}
      {dots.map((d) => <circle key={`${d.x},${d.y}`} className="sch-junction" cx={d.x} cy={d.y} r={0.42} />)}
      {sheet.junctions.map((j) => <circle key={j.id} className="sch-junction" cx={j.x} cy={j.y} r={0.42} />)}
      {sheet.components.map((c) => <ComponentView key={c.id} comp={c} symbol={findSymbol(project, c.symbolId)} />)}
      {sheet.labels.map((l) => <LabelView key={l.id} label={l} />)}
      {sheet.texts.map((t) => <text key={t.id} className="sch-text" x={t.x} y={t.y} fontSize={t.size}>{t.text}</text>)}
    </>
  );
});

/** Add a curve, or take it away if it is there. */
export function toggleProbe(id: string): boolean {
  const s = sim.get(), now = probesOf(doc.get(), s.plan, s.result);
  if (!now.includes(id) && now.length >= MOST) return false;
  editSim(doc, (set) => {
    set.probes = now.includes(id) ? now.filter((k) => k !== id) : [...now, id];
  });
  return true;
}

export function SimSchematic() {
  const project = useDoc((p) => p);
  const sheetId = useUi((s) => s.sheetId);
  const sheet = getSheet(project, sheetId);
  const { result, plan, hover, pinned } = useStore(sim, (s) => s);
  const vp = useViewport({ x: 60, y: 60, k: 5 });
  const [over, setOver] = useState<{ net?: string; ref?: string } | null>(null);
  const [full, setFull] = useState(false);
  const net = useMemo(() => buildNetlist(project), [project.sheets, project.symbols]);
  // The whole sheet in view, again whenever the room for it changes.
  useEffect(() => {
    const el = vp.svgRef.current;
    if (!el) return;
    let t = 0;
    const fit = (): void => {
      clearTimeout(t);
      t = window.setTimeout(() => vp.fit(sheetExtent(doc.get(), getSheet(doc.get(), ui.get().sheetId)), 28), 40);
    };
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => {
      clearTimeout(t);
      ro.disconnect();
    };
  }, [sheetId, vp.fit, project.sheets.length]);

  const probes = probesOf(project, plan, result), colors = colorsOf(probes);
  const at = hover ?? pinned;
  /** What a net or a part has at the moment looked at; without one, on average towards the end. */
  const read = useMemo(() => {
    if (!result) return () => null;
    if (result.mode === 'frequency') return (name: string): number | null => (at !== null && result.db[name] ? valueAt(result.hertz, result.db[name], at) : null);
    const end = result.time[result.time.length - 1] ?? 0, cache = new Map<string, number | null>();
    return (name: string, amps = false): number | null => {
      const y = amps ? result.amps[name] : result.volts[name];
      if (!y) return null;
      if (at !== null) return valueAt(result.time, y, at);
      const key = `${amps}${name}`;
      if (!cache.has(key)) cache.set(key, statsOf(result.time, y, end * 0.9).mean);
      return cache.get(key)!;
    };
  }, [result, at]);

  // Where the voltage of each net is written: beside its longest wire, or at a pin when it has none here.
  const places = useMemo(() => {
    const best = new Map<string, { x: number; y: number; len: number; flat: boolean }>();
    for (const w of sheet.wires) {
      const name = net.wireNet[w.id], len = Math.hypot(w.x2 - w.x1, w.y2 - w.y1);
      if (!name || isGroundNetName(name) || (best.get(name)?.len ?? 0) >= len) continue;
      best.set(name, { x: (w.x1 + w.x2) / 2, y: (w.y1 + w.y2) / 2, len, flat: Math.abs(w.y2 - w.y1) < Math.abs(w.x2 - w.x1) });
    }
    for (const p of sheetPins(project, sheet)) {
      const name = net.pinNetById[`${p.comp.id}:${p.pin.number}`];
      if (!name || isGroundNetName(name) || best.has(name) || p.symbol.power) continue;
      best.set(name, { x: p.x, y: p.y, len: 0, flat: p.dir === 0 || p.dir === 180 });
    }
    return [...best].map(([name, p]) => ({ name, ...p }));
  }, [sheet, net, project.symbols]);

  const unit = result?.mode === 'frequency' ? 'dB' : 'V';
  const say = (v: number, u = unit): string => (u === 'dB' ? `${v.toFixed(1)} dB` : si(v, u));
  const hitAt = (e: React.PointerEvent): { net?: string; ref?: string } | null => {
    const w = vp.toWorld(e.clientX, e.clientY), hit = hitTest(project, sheet, w.x, w.y, 6 / vp.view.k);
    if (!hit) return null;
    if (hit.kind === 'wire') return { net: net.wireNet[hit.id] };
    if (hit.kind === 'label') return { net: net.labelNet[hit.id] };
    if (hit.kind !== 'component') return null;
    const c = sheet.components.find((k) => k.id === hit.id)!, sym = findSymbol(project, c.symbolId);
    if (sym?.power) return { net: net.pinNetById[`${c.id}:${sym.pins[0].number}`] };
    return { ref: c.ref };
  };
  const click = (e: React.PointerEvent): void => {
    const h = hitAt(e);
    if (!h || !result) return;
    const key = h.ref ? currentKey(result, h.ref) : null;
    const id = h.net && !isGroundNetName(h.net) && (result.mode === 'frequency' ? result.db[h.net] : result.volts[h.net]) ? h.net : key ? `I:${key}` : null;
    if (id && !toggleProbe(id)) ui.patch({ status: `Six curves at most: take one away first.` });
  };
  // The figures keep their size on screen whatever the zoom; where two would overlap, the more telling one stays.
  const badges = useMemo(() => {
    if (!result) return [];
    const { x: vx, y: vy, k } = vp.view, out: { key: string; x: number; y: number; w: number; text: string; color?: string; rank: number }[] = [];
    const put = (key: string, wx: number, wy: number, text: string, color: string | undefined, middle: boolean, rank: number): void => {
      const w = text.length * 6.4 + 10 + (color ? 10 : 0), x = wx * k + vx - (middle ? w / 2 : 0);
      out.push({ key, x, y: wy * k + vy, w, text, color, rank });
    };
    for (const p of places) {
      const v = read(p.name);
      if (v === null) continue;
      const rank = colors.has(p.name) ? 0 : over?.net === p.name ? 1 : plan?.rails.some((r) => r.net === p.name) || plan?.supplies.some((r) => r.net === p.name) ? 2 : /^Net-/.test(p.name) ? 4 : 3;
      put(p.name, p.flat ? p.x : p.x + 0.5, p.flat ? p.y - 8 / k - 0.25 : p.y, say(v), colors.get(p.name), p.flat, rank);
    }
    for (const c of sheet.components) {
      const key = currentKey(result, c.ref), color = key ? colors.get(`I:${key}`) : undefined, v = key && color ? read(key, true) : null;
      if (v === null || v === undefined) continue;
      const b = componentBBox(project, c, false);
      put(`I:${key}`, (b.x1 + b.x2) / 2, b.y2 + 10 / k + 0.3, si(v, 'A'), color, true, 0);
    }
    const kept: typeof out = [];
    for (const b of out.sort((p, q) => p.rank - q.rank)) if (!kept.some((o) => b.x < o.x + o.w + 2 && o.x < b.x + b.w + 2 && Math.abs(b.y - o.y) < 17)) kept.push(b);
    return kept;
  }, [result, places, read, vp.view, probes.join('\n'), over?.net, plan, sheet, project.symbols]);
  const overKey = over?.ref ? currentKey(result, over.ref) : null;
  const hint = !result ? ''
    : over?.net && !isGroundNetName(over.net) && read(over.net) !== null ? `${over.net}: ${say(read(over.net)!)} — click to ${probes.includes(over.net) ? 'take its curve away' : 'show its curve'}`
    : over?.net && isGroundNetName(over.net) ? `${over.net}: 0 V, by definition`
    : overKey && read(overKey, true) !== null ? `${overKey}: ${si(read(overKey, true)!, 'A')} — click to ${probes.includes(`I:${overKey}`) ? 'take its curve away' : 'show its current'}`
    : over?.ref ? `${over.ref} has no current of its own here`
    : at !== null ? `Values at ${si(at, result.mode === 'time' ? 's' : 'Hz', 4)}. Click a wire or a part for its curve.`
    : result.mode === 'time' ? 'Values are averages over the end of the run; point at the curves to see a moment. Click a wire or a part for its curve.' : 'Point at the curves to see the values at a frequency.';

  return (
    <div className={`canvas-wrap sim-sch${full ? ' full' : ''}`}>
      <svg
        ref={vp.svgRef} className="canvas sch"
        onPointerDown={(e) => vp.panStart(e, true)}
        onPointerMove={(e) => {
          if (!vp.panMove(e)) setOver(hitAt(e));
        }}
        onPointerUp={(e) => {
          const moved = vp.panEnd(e);
          if (moved !== null && moved < 4 && e.button === 0) click(e);
        }}
        onPointerLeave={() => setOver(null)}
        onContextMenu={(e) => e.preventDefault()}
      >
        <g transform={`translate(${vp.view.x} ${vp.view.y}) scale(${vp.view.k})`}>
          <Drawing project={project} sheet={sheet} />
          {sheet.wires.map((w) => {
            const name = net.wireNet[w.id], color = colors.get(name);
            return color || over?.net === name ? <line key={w.id} className="sim-wire" x1={w.x1} y1={w.y1} x2={w.x2} y2={w.y2} stroke={color ?? '#b6f5c2'} /> : null;
          })}
          {sheet.components.map((c) => {
            const key = currentKey(result, c.ref), color = key ? colors.get(`I:${key}`) : undefined;
            if (!color && over?.ref !== c.ref) return null;
            const b = componentBBox(project, c, false);
            return <rect key={c.id} className="sim-part" x={b.x1 - 0.4} y={b.y1 - 0.4} width={b.x2 - b.x1 + 0.8} height={b.y2 - b.y1 + 0.8} stroke={color ?? '#b6f5c2'} />;
          })}
        </g>
        {badges.map((b) => (
          <g key={b.key} className="sim-badge" pointerEvents="none">
            <rect x={b.x} y={b.y - 8} width={b.w} height={16} rx={4} />
            {b.color && <circle cx={b.x + 8} cy={b.y} r={3.5} fill={b.color} />}
            <text x={b.x + (b.color ? 15 : 5)} y={b.y} fontSize={10.5} dominantBaseline="central">{b.text}</text>
          </g>
        ))}
      </svg>
      <div className="sheet-tabs">
        {project.sheets.length > 1 && project.sheets.map((s) => (
          <button key={s.id} className={`sheet-tab${s.id === sheet.id ? ' active' : ''}`} onClick={() => ui.patch({ sheetId: s.id })}>{s.name}</button>
        ))}
        <button className="sheet-tab action" onClick={() => setFull((f) => !f)} title="Give the schematic more or less of the window">{full ? 'Show the curves' : 'Larger'}</button>
      </div>
      <div className="canvas-hint"><span>{hint}</span></div>
    </div>
  );
}
