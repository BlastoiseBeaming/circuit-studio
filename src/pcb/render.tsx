// SVG drawing of placed footprints.
import { memo } from 'react';
import type { BoardComponent, BoardLayer, FootprintDef, FpGraphic, Pad } from '../core/types';
import { rotatePt } from '../core/geom';
import { placedGraphics } from '../core/labels';
import { strokeWidth, textStrokes } from '../core/strokeFont';
import { LAYER_COLORS, THRU_PAD_COLOR } from './layers';

function arcPath(cx: number, cy: number, r: number, a0: number, a1: number): string {
  let sweep = (((a1 - a0) % 360) + 360) % 360;
  if (sweep === 0) sweep = 360;
  const s = rotatePt(r, 0, a0);
  const e = rotatePt(r, 0, a1);
  return `M${cx + s.x} ${cy + s.y}A${r} ${r} 0 ${sweep > 180 ? 1 : 0} 0 ${cx + e.x} ${cy + e.y}`;
}

function Graphic({ g, color, ref_, value }: { g: FpGraphic; color: string; ref_: string; value: string }) {
  switch (g.kind) {
    case 'line':
      return <line x1={g.x1} y1={g.y1} x2={g.x2} y2={g.y2} stroke={color} strokeWidth={g.width} strokeLinecap="round" />;
    case 'circle':
      return <circle cx={g.cx} cy={g.cy} r={g.r} stroke={color} strokeWidth={g.width} fill={g.fill ? color : 'none'} />;
    case 'arc':
      return <path d={arcPath(g.cx, g.cy, g.r, g.a0, g.a1)} stroke={color} strokeWidth={g.width} fill="none" strokeLinecap="round" />;
    case 'poly': {
      const pts: string[] = [];
      for (let i = 0; i < g.pts.length; i += 2) pts.push(`${g.pts[i]},${g.pts[i + 1]}`);
      return <polygon points={pts.join(' ')} stroke={color} strokeWidth={g.width} fill={g.fill ? color : 'none'} strokeLinejoin="round" />;
    }
    case 'text': {
      // Drawn with the same single-stroke font the Gerber export uses, so the
      // screen shows exactly what gets printed on the board.
      const text = g.text.replace(/%R/g, () => ref_).replace(/%V/g, () => value);
      const strokes = textStrokes(text, g.x, g.y, { size: g.size, rot: g.rot ?? 0 });
      return (
        <g stroke={color} strokeWidth={strokeWidth(g.size)} fill="none" strokeLinecap="round" strokeLinejoin="round">
          {strokes.map((pl, i) => <polyline key={i} points={pl.join(' ')} />)}
        </g>
      );
    }
  }
}

function PadShape({ pad, fill, cls }: { pad: Pad; fill: string; cls: string }) {
  const { w, h } = pad;
  const t = `translate(${pad.x} ${pad.y}) rotate(${-(pad.rot ?? 0)})`;
  if (pad.shape === 'circle') return <circle className={cls} transform={t} r={Math.min(w, h) / 2} fill={fill} />;
  const rx = pad.shape === 'oval' ? Math.min(w, h) / 2 : pad.shape === 'roundrect' ? Math.min(w, h) * (pad.rratio ?? 0.25) : 0;
  return <rect className={cls} transform={t} x={-w / 2} y={-h / 2} width={w} height={h} rx={rx} fill={fill} />;
}

/** The drilled hole of a pad: a circle, or a rounded slot along the pad's longer side. */
function Hole({ pad, cls }: { pad: Pad; cls: string }) {
  const d = pad.drill ?? 0;
  // Drawn in the pad's own frame, where a hole that is off the middle says how far.
  const t = `translate(${pad.x} ${pad.y}) rotate(${-(pad.rot ?? 0)})`;
  const ox = pad.holeX ?? 0, oy = pad.holeY ?? 0;
  if (!pad.slotLength || pad.slotLength <= d) return <circle transform={t} cx={ox} cy={oy} r={d / 2} className={cls} />;
  const w = pad.h >= pad.w ? d : pad.slotLength;
  const h = pad.h >= pad.w ? pad.slotLength : d;
  return <rect className={cls} transform={t} x={ox - w / 2} y={oy - h / 2} width={w} height={h} rx={d / 2} />;
}

export interface FootprintViewProps {
  comp: BoardComponent;
  fp: FootprintDef | undefined;
  selected?: boolean;
  highlightNet?: string | null;
  hidden: Set<BoardLayer>;
  /** Draw pad numbers and net names (only worth it when zoomed in). */
  padText?: boolean;
  dim?: boolean;
}

export const FootprintView = memo(function FootprintView({ comp, fp, selected, highlightNet, hidden, padText, dim }: FootprintViewProps) {
  const bottom = comp.side === 'bottom';
  const t = `translate(${comp.x} ${comp.y}) rotate(${-comp.rot}) scale(${bottom ? -1 : 1} 1)`;
  if (!fp) {
    return (
      <g transform={t}>
        <rect x={-1.5} y={-1.5} width={3} height={3} fill="none" stroke="#ef6461" strokeWidth={0.15} />
        <text className="pcb-text" fontSize={1} fill="#ef6461" textAnchor="middle" dominantBaseline="central">{comp.ref}?</text>
      </g>
    );
  }
  const side = bottom ? 'B' : 'F';
  const layerOf = { silk: `${side}.SilkS`, fab: `${side}.Fab`, courtyard: `${side}.CrtYd` } as const;
  const cuLayer = bottom ? 'B.Cu' : 'F.Cu';
  const smdVisible = !hidden.has(cuLayer);
  const anyCopper = !hidden.has('F.Cu') || !hidden.has('B.Cu') || !hidden.has('In1.Cu') || !hidden.has('In2.Cu');
  return (
    <g transform={t} className={`pcb-comp${selected ? ' selected' : ''}${dim ? ' dim' : ''}`}>
      {placedGraphics(comp, fp).map((g, i) => {
        const layer = layerOf[g.layer];
        if (hidden.has(layer)) return null;
        return <Graphic key={i} g={g} color={selected && g.layer !== 'fab' ? '#ffffff' : LAYER_COLORS[layer]} ref_={comp.ref} value={comp.value} />;
      })}
      {fp.pads.map((pad, i) => {
        const net = comp.padNets[pad.number];
        const hl = !!highlightNet && net === highlightNet;
        if (pad.type === 'npth') {
          return <Hole key={i} pad={pad.drill ? pad : { ...pad, drill: pad.w }} cls="pcb-npth" />;
        }
        if (pad.type === 'smd' ? !smdVisible : !anyCopper) return null;
        const fill = pad.type === 'thru' ? THRU_PAD_COLOR : LAYER_COLORS[cuLayer];
        const size = Math.min(pad.w, pad.h);
        return (
          <g key={i}>
            <PadShape pad={pad} fill={fill} cls={`pcb-pad${hl ? ' hl' : ''}`} />
            {pad.drill && <Hole pad={pad} cls="pcb-hole" />}
            {padText && size >= 0.25 && (
              <text
                className="pcb-padtext"
                fontSize={Math.min(size * 0.55, 0.9)}
                textAnchor="middle"
                dominantBaseline="central"
                transform={`translate(${pad.x} ${pad.y}) scale(${bottom ? -1 : 1} 1) rotate(${comp.rot})`}
              >
                {pad.number}
              </text>
            )}
          </g>
        );
      })}
    </g>
  );
});
