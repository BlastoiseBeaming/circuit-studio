// SVG drawing of schematic objects. Graphics are drawn inside a transformed
// group; text is drawn separately in sheet coordinates so it never ends up
// mirrored or upside down.
import { memo } from 'react';
import type { NetLabel, Rot, SchComponent, SchFrame, SymbolDef, SymPin, SymShape } from '../core/types';
import { rotatePt, schDir, schToWorld } from '../core/geom';
import { dirText, dirVec, fieldPositions, symbolBBox } from './schgeom';
import { type FrameLook, NOTE_SIZE, TITLE_SIZE } from './frames';

function arcPath(cx: number, cy: number, r: number, a0: number, a1: number): string {
  let sweep = (((a1 - a0) % 360) + 360) % 360;
  if (sweep === 0) sweep = 360;
  const s = rotatePt(r, 0, a0);
  const e = rotatePt(r, 0, a1);
  // Our angles run counter-clockwise on screen, which is sweep-flag 0 in SVG.
  return `M${cx + s.x} ${cy + s.y}A${r} ${r} 0 ${sweep > 180 ? 1 : 0} 0 ${cx + e.x} ${cy + e.y}`;
}

function Shape({ s }: { s: SymShape }) {
  const fill = s.kind !== 'arc' && s.kind !== 'text' ? s.fill : undefined;
  const cls = fill === 'solid' ? 'sch-fill-solid' : fill === 'body' ? 'sch-fill-body' : 'sch-fill-none';
  const sw = s.width ?? 0.18;
  switch (s.kind) {
    case 'line': {
      const pts: string[] = [];
      for (let i = 0; i < s.pts.length; i += 2) pts.push(`${s.pts[i]},${s.pts[i + 1]}`);
      return <polyline className={cls} points={pts.join(' ')} strokeWidth={sw} />;
    }
    case 'rect':
      return <rect className={cls} x={s.x} y={s.y} width={s.w} height={s.h} strokeWidth={sw} />;
    case 'circle':
      return <circle className={cls} cx={s.cx} cy={s.cy} r={s.r} strokeWidth={sw} />;
    case 'arc':
      return <path className="sch-fill-none" d={arcPath(s.cx, s.cy, s.r, s.a0, s.a1)} strokeWidth={sw} />;
    case 'text':
      return (
        <text className="sch-symtext" x={s.x} y={s.y} fontSize={s.size} textAnchor={s.anchor ?? 'middle'} dominantBaseline="central">
          {s.text}
        </text>
      );
  }
}

/** Symbol body and pin strokes in symbol space. */
export const SymbolGraphics = memo(function SymbolGraphics({ symbol, unit = 1 }: { symbol: SymbolDef; unit?: number }) {
  return (
    <g className="sch-sym">
      {symbol.shapes.map((s, i) => (s.unit === undefined || s.unit === unit ? <Shape key={i} s={s} /> : null))}
      {symbol.pins.map((p, i) => {
        if (p.unit !== undefined && p.unit !== unit) return null;
        if (p.length <= 0) return null;
        const d = dirVec(p.dir);
        return <line key={`p${i}`} className="sch-pin" x1={p.x} y1={p.y} x2={p.x + d.x * p.length} y2={p.y + d.y * p.length} strokeWidth={0.15} />;
      })}
    </g>
  );
});

/** "~{CS}" style names draw with an overbar. */
function PinName({ name }: { name: string }) {
  const m = name.match(/^~\{([^}]*)\}(.*)$/);
  if (!m) return <>{name}</>;
  return (
    <>
      <tspan textDecoration="overline">{m[1]}</tspan>
      {m[2]}
    </>
  );
}

function pinTexts(c: Pick<SchComponent, 'x' | 'y' | 'rot' | 'mirror'>, sym: SymbolDef, p: SymPin, key: string) {
  const out = [];
  const pos = schToWorld(c, p.x, p.y);
  const dir = schDir(c, p.dir);
  const d = dirVec(dir);
  if (!sym.hidePinNames && !p.hidden && p.name && p.name !== '~') {
    const t = dirText(dir);
    const x = pos.x + d.x * (p.length + 0.55);
    const y = pos.y + d.y * (p.length + 0.55);
    out.push(
      <text key={`${key}n`} className="sch-pin-name" fontSize={1.1} textAnchor={t.anchor} dominantBaseline="central" transform={`translate(${x} ${y}) rotate(${t.rotate})`}>
        <PinName name={p.name} />
      </text>,
    );
  }
  if (!sym.hidePinNumbers && !p.hidden && p.length >= 1.2) {
    const mx = pos.x + (d.x * p.length) / 2;
    const my = pos.y + (d.y * p.length) / 2;
    const horizontal = dir === 0 || dir === 180;
    out.push(
      <text
        key={`${key}#`}
        className="sch-pin-num"
        fontSize={0.9}
        textAnchor="middle"
        transform={horizontal ? `translate(${mx} ${my - 0.3})` : `translate(${mx - 0.3} ${my}) rotate(-90)`}
      >
        {p.number}
      </text>,
    );
  }
  return out;
}

export interface ComponentViewProps {
  comp: SchComponent;
  symbol: SymbolDef | undefined;
  selected?: boolean;
  ghost?: boolean;
  /** Pin numbers whose connection point touches nothing, drawn with a small ring. */
  openPins?: string;
}

export const ComponentView = memo(function ComponentView({ comp, symbol, selected, ghost, openPins }: ComponentViewProps) {
  if (!symbol) {
    return (
      <g className="sch-missing">
        <rect x={comp.x - 2.54} y={comp.y - 2.54} width={5.08} height={5.08} />
        <text x={comp.x} y={comp.y} fontSize={1.2} textAnchor="middle" dominantBaseline="central">
          {comp.ref} ?
        </text>
      </g>
    );
  }
  const unit = comp.unit ?? 1;
  const f = fieldPositions(comp, symbol);
  const open = new Set(openPins ? openPins.split(',') : []);
  return (
    <g className={`sch-comp${selected ? ' selected' : ''}${ghost ? ' ghost' : ''}${symbol.power ? ' power' : ''}${comp.dnp ? ' dnp' : ''}`}>
      <g transform={`translate(${comp.x} ${comp.y}) rotate(${-comp.rot}) scale(${comp.mirror ? -1 : 1} 1)`}>
        <SymbolGraphics symbol={symbol} unit={unit} />
      </g>
      {symbol.pins.map((p, i) => {
        if (p.unit !== undefined && p.unit !== unit) return null;
        const pos = schToWorld(comp, p.x, p.y);
        return (
          <g key={i}>
            {pinTexts(comp, symbol, p, String(i))}
            {open.has(p.number) && !symbol.power && <circle className="sch-pin-open" cx={pos.x} cy={pos.y} r={0.32} />}
          </g>
        );
      })}
      {symbol.power ? (
        <text className="sch-power-val" x={f.value.x} y={f.value.y} fontSize={1.2} textAnchor={f.value.anchor} dominantBaseline="central">
          {comp.value}
        </text>
      ) : (
        <>
          <text className="sch-ref" x={f.ref.x} y={f.ref.y} fontSize={1.3} textAnchor={f.ref.anchor} dominantBaseline="central">
            {comp.ref}
          </text>
          <text className="sch-val" x={f.value.x} y={f.value.y} fontSize={1.2} textAnchor={f.value.anchor} dominantBaseline="central">
            {comp.value}
          </text>
        </>
      )}
    </g>
  );
});

export const LabelView = memo(function LabelView({ label, selected, highlighted }: { label: NetLabel; selected?: boolean; highlighted?: boolean }) {
  const t = dirText(label.rot);
  const d = dirVec(label.rot);
  // Written above the wire it names, or continuing from the end of one.
  const over = label.over && label.rot === 0;
  const x = over ? label.x + 0.2 : label.x + d.x * 0.7;
  const y = over ? label.y - 0.95 : label.y + d.y * 0.7;
  return (
    <g className={`sch-label${selected ? ' selected' : ''}${highlighted ? ' hl' : ''}`}>
      {!over && <circle cx={label.x} cy={label.y} r={0.22} />}
      <text fontSize={1.3} textAnchor={t.anchor} dominantBaseline="central" transform={`translate(${x} ${y}) rotate(${t.rotate})`}>
        {label.name}
      </text>
    </g>
  );
});

/** Small symbol preview for the library list. */
export function SymbolPreview({ symbol, size = 72, allNames }: { symbol: SymbolDef; size?: number; allNames?: boolean }) {
  const b = symbolBBox(symbol, 1, true);
  const pad = 1.5;
  const w = b.x2 - b.x1 + pad * 2;
  const h = b.y2 - b.y1 + pad * 2;
  const probe: SchComponent = { id: 'preview', symbolId: symbol.id, ref: '', value: '', x: 0, y: 0, rot: 0 as Rot };
  return (
    <svg className="sym-preview" width={size} height={size} viewBox={`${b.x1 - pad} ${b.y1 - pad} ${w} ${h}`} preserveAspectRatio="xMidYMid meet">
      <g className="sch-comp">
        <SymbolGraphics symbol={symbol} />
        {(allNames || symbol.pins.length <= 16) && symbol.pins.map((p, i) => <g key={i}>{pinTexts(probe, symbol, p, String(i))}</g>)}
      </g>
    </svg>
  );
}

/** A frame as it is drawn: a dashed line, its title above the top left corner, what it does below the bottom left. */
export function FrameView({ frame, look, selected }: { frame: SchFrame; look: FrameLook; selected?: boolean }) {
  const { box, title, note } = look;
  return (
    <g className={`sch-frame${selected ? ' selected' : ''}${frame.parts?.length ? '' : ' loose'}`}>
      <rect x={box.x1} y={box.y1} width={Math.max(0, box.x2 - box.x1)} height={Math.max(0, box.y2 - box.y1)} rx={1.2} />
      {frame.title && <text className="sch-frame-title" x={title.x} y={title.y} fontSize={TITLE_SIZE}>{frame.title}</text>}
      {note.lines.map((line, i) => <text key={i} className="sch-frame-note" x={note.x} y={note.y + i * NOTE_SIZE * 1.25} fontSize={NOTE_SIZE}>{line}</text>)}
    </g>
  );
}
