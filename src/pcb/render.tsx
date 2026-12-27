// SVG drawing of placed footprints.
import { memo } from 'react';
import type { BoardComponent, BoardLayer, CopperLayer, FootprintDef, FpGraphic, Pad, Project, Track, Via, Zone } from '../core/types';
import type { RatLine } from '../core/board';
import { rotatePt } from '../core/geom';
import { fillSvgPath, type ZoneFill } from '../core/zones';
import { findFootprint } from '../library';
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

/** The fill and the outline of one pour. The path of a fill is long (tens of thousands of points on a big board): made again only when the fill is another. */
const PourView = memo(function PourView({ zone, fill, selected, lit, color }: { zone: Zone; fill: ZoneFill | undefined; selected: boolean; lit: boolean; color: string }) {
  return (
    <g className={`pcb-zone${selected ? ' selected' : ''}${lit ? ' hl' : ''}`}>
      <path className="pcb-zone-fill" d={fillSvgPath(fill ?? [])} fillRule="evenodd" fill={color} />
      <polygon className="pcb-zone-outline" points={zone.pts.join(' ')} stroke={color} />
    </g>
  );
});

// The board is drawn by parts that are left alone until what they show changes: moving the pointer, the track
// being drawn and the view (a transform on the group round them) cost nothing here, however much is on the board.
// Whoever uses them has to pass the same lists and sets for as long as nothing in them changed.

/** The pours and tracks of one copper layer. */
export const LayerCopper = memo(function LayerCopper({ layer, active, zones, fills, tracks, selected, highlightNet }: { layer: CopperLayer; active: boolean; zones: Zone[]; fills: Map<string, ZoneFill>; tracks: Track[]; selected: Set<string>; highlightNet: string | null }) {
  const color = LAYER_COLORS[layer];
  return (
    <g className={`pcb-layer${active ? ' active' : ''}`}>
      {zones.filter((z) => z.layer === layer && !z.keepout).map((z) => (
        <PourView key={z.id} zone={z} fill={fills.get(z.id)} selected={selected.has(z.id)} lit={!!highlightNet && z.net === highlightNet} color={color} />
      ))}
      {tracks.map((t) => (
        <line
          key={t.id}
          className={`pcb-track${selected.has(t.id) ? ' selected' : ''}${highlightNet && t.net === highlightNet ? ' hl' : ''}`}
          x1={t.x1} y1={t.y1} x2={t.x2} y2={t.y2}
          stroke={color} strokeWidth={t.width}
        />
      ))}
    </g>
  );
});

export const ViaDots = memo(function ViaDots({ vias, selected, highlightNet }: { vias: Via[]; selected: Set<string>; highlightNet: string | null }) {
  return (
    <>
      {vias.map((v) => (
        <g key={v.id} className={`pcb-via${selected.has(v.id) ? ' selected' : ''}${highlightNet && v.net === highlightNet ? ' hl' : ''}`}>
          <circle cx={v.x} cy={v.y} r={v.dia / 2} className="pcb-via-ring" />
          <circle cx={v.x} cy={v.y} r={v.drill / 2} className="pcb-hole" />
        </g>
      ))}
    </>
  );
});

/** The connections still open. */
export const RatLines = memo(function RatLines({ ratsnest, highlightNet }: { ratsnest: RatLine[]; highlightNet: string | null }) {
  return (
    <>
      {ratsnest.map((r, i) => (
        <line key={i} className={`pcb-rat${highlightNet && r.net === highlightNet ? ' hl' : ''}`} x1={r.x1} y1={r.y1} x2={r.x2} y2={r.y2} />
      ))}
    </>
  );
});

/** Every part on the board. */
export const Footprints = memo(function Footprints({ components, footprints, selected, highlightNet, hidden, padText }: { components: BoardComponent[]; footprints: Project['footprints']; selected: Set<string>; highlightNet: string | null; hidden: Set<BoardLayer>; padText: boolean }) {
  const from = { footprints };
  return (
    <>
      {components.map((c) => (
        <FootprintView key={c.id} comp={c} fp={findFootprint(from, c.footprintId)} selected={selected.has(c.id)} highlightNet={highlightNet} hidden={hidden} padText={padText} />
      ))}
    </>
  );
});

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
