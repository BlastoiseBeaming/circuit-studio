// KiCad symbols (from a .kicad_sym library or the `lib_symbols` of a schematic)
// as symbols of this program.
//
// What differs: KiCad draws a symbol with Y pointing UP, this program with Y
// down, so every Y is negated. A pin's angle says which way the pin runs from
// its connection point toward the body, counter-clockwise from +X in both, and
// negating Y keeps "up on the page" up, so the angle carries over as it is.
import type { PinType, Rot, SymbolDef, SymFill, SymPin, SymShape } from '../core/types';
import type { Notes } from './footprint';
import { flag, kid, kids, num, points, prop, str, type SxList } from './sexpr';
import { arcThrough, bezier, drawnArc, tidy } from './shapes';

const PIN_TYPES: Record<string, PinType> = {
  input: 'input', output: 'output', bidirectional: 'bidirectional', tri_state: 'tristate', passive: 'passive', free: 'passive',
  unspecified: 'unspecified', power_in: 'power_in', power_out: 'power_out', open_collector: 'open_collector', open_emitter: 'open_emitter',
  no_connect: 'no_connect', unconnected: 'no_connect',
};

const fillOf = (g: SxList): SymFill | undefined => {
  const t = str(kid(kid(g, 'fill'), 'type'), 1);
  return t === 'outline' ? 'solid' : t === 'background' ? 'body' : undefined;
};

/** The id a KiCad symbol gets here. */
export const symbolId = (name: string): string => `kicad:${name}`;

/**
 * Every symbol among the given `(symbol "Name" ...)` lists, by its KiCad name. One that is
 * derived from another (`extends`) is drawn as that one.
 */
export function readSymbols(nodes: SxList[], notes: Notes): Map<string, SymbolDef> {
  const byName = new Map(nodes.map((n) => [str(n, 1) ?? '', n]));
  const out = new Map<string, SymbolDef>();
  for (const node of nodes) {
    const name = str(node, 1) ?? '';
    if (!name) continue;
    // What it is drawn with: its own units, or those of the symbol it derives from.
    let drawn = node;
    for (let i = 0; i < 8; i++) {
      const parent = str(kid(drawn, 'extends'), 1);
      if (!parent) break;
      const lib = name.includes(':') ? name.slice(0, name.indexOf(':') + 1) : '';
      const found = byName.get(parent) ?? byName.get(lib + parent);
      if (!found) {
        notes.add('symbols derived from one that is not in the file, left empty', name);
        break;
      }
      drawn = found;
    }
    out.set(name, readSymbol(name, node, drawn, notes));
  }
  return out;
}

function readSymbol(name: string, node: SxList, drawn: SxList, notes: Notes): SymbolDef {
  const entry = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
  const pins: SymPin[] = [];
  const shapes: SymShape[] = [];
  let units = 1;
  for (const part of kids(drawn, 'symbol')) {
    // "Name_2_1": unit 2 (0 is every unit), style 1 (2 is the other way of drawing logic gates, not used here).
    const m = /_(\d+)_(\d+)$/.exec(str(part, 1) ?? '');
    const unit = m ? Number(m[1]) : 0, style = m ? Number(m[2]) : 1;
    if (style > 1) continue;
    units = Math.max(units, unit);
    const of = unit > 0 ? { unit } : {};
    for (const g of part) {
      if (!Array.isArray(g)) continue;
      const w = num(kid(kid(g, 'stroke'), 'width'), 1, 0);
      const pen = { ...of, ...(w > 0 ? { width: w } : {}) };
      const fill = fillOf(g);
      const s = kid(g, 'start'), e = kid(g, 'end'), c = kid(g, 'center'), mid = kid(g, 'mid');
      switch (g[0]) {
        case 'rectangle': {
          const x1 = num(s, 1), y1 = -num(s, 2), x2 = num(e, 1), y2 = -num(e, 2);
          shapes.push({ kind: 'rect', x: tidy(Math.min(x1, x2)), y: tidy(Math.min(y1, y2)), w: tidy(Math.abs(x2 - x1)), h: tidy(Math.abs(y2 - y1)), ...(fill ? { fill } : {}), ...pen });
          break;
        }
        case 'polyline':
        case 'bezier': {
          const raw = points(g);
          const pts = (g[0] === 'bezier' ? bezier(raw, 12) : raw).map((v, i) => tidy(i % 2 ? -v : v));
          if (pts.length >= 4) shapes.push({ kind: 'line', pts, ...(fill ? { fill } : {}), ...pen });
          break;
        }
        case 'circle': {
          const r = num(kid(g, 'radius'), 1, 0);
          if (r > 0) shapes.push({ kind: 'circle', cx: tidy(num(c, 1)), cy: tidy(-num(c, 2)), r, ...(fill ? { fill } : {}), ...pen });
          break;
        }
        case 'arc': {
          const sx = num(s, 1), sy = -num(s, 2), ex = num(e, 1), ey = -num(e, 2);
          let mx: number, my: number;
          if (mid) [mx, my] = [num(mid, 1), -num(mid, 2)];
          else {
            // The first files of KiCad 6 gave the centre instead; the arc is the short way round.
            const rad = kid(g, 'radius'), at = kid(rad, 'at');
            const cx = num(at, 1), cy = -num(at, 2), r = Math.hypot(sx - cx, sy - cy);
            const hx = (sx + ex) / 2 - cx, hy = (sy + ey) / 2 - cy, hl = Math.hypot(hx, hy) || 1;
            [mx, my] = [cx + (hx / hl) * r, cy + (hy / hl) * r];
          }
          const arc = arcThrough(sx, sy, mx, my, ex, ey);
          if (arc) shapes.push({ kind: 'arc', ...drawnArc(arc), ...pen });
          else shapes.push({ kind: 'line', pts: [sx, sy, ex, ey].map(tidy), ...pen });
          break;
        }
        case 'text': {
          const at = kid(g, 'at'), fx = kid(g, 'effects');
          const text = str(g, 1) ?? '';
          if (!text.trim() || flag(fx, 'hide')) break;
          const just = kid(fx, 'justify');
          const anchor = just?.includes('left') ? 'start' : just?.includes('right') ? 'end' : undefined;
          shapes.push({ kind: 'text', x: tidy(num(at, 1)), y: tidy(-num(at, 2)), text, size: num(kid(kid(fx, 'font'), 'size'), 1, 1.27) || 1.27, ...(anchor ? { anchor } : {}), ...of });
          break;
        }
        case 'pin': {
          const at = kid(g, 'at');
          const angle = ((Math.round(num(at, 3) / 90) * 90) % 360 + 360) % 360;
          const type = PIN_TYPES[str(g, 1) ?? ''] ?? 'unspecified';
          const pin: SymPin = { number: str(kid(g, 'number'), 1) ?? '', name: str(kid(g, 'name'), 1) ?? '~', x: tidy(num(at, 1)), y: tidy(-num(at, 2)), length: num(kid(g, 'length'), 1, 2.54), dir: angle as Rot, type, ...of };
          if (flag(g, 'hide', 3)) pin.hidden = true;
          pins.push(pin);
          break;
        }
        default:
      }
    }
  }
  if (!pins.length && !shapes.length) notes.add('symbols with nothing drawn in them', name);
  const power = !!kid(drawn, 'power') || !!kid(node, 'power');
  const reference = prop(node, 'Reference') ?? prop(drawn, 'Reference') ?? 'U';
  const footprint = prop(node, 'Footprint') ?? '';
  const description = prop(node, 'Description') ?? prop(node, 'ki_description') ?? prop(drawn, 'Description') ?? prop(drawn, 'ki_description');
  const keywords = (prop(node, 'ki_keywords') ?? prop(drawn, 'ki_keywords') ?? '').split(/\s+/).filter(Boolean).slice(0, 12);
  const hides = (n: SxList | undefined): boolean => !!n && (flag(n, 'hide') || n.includes('hide'));
  const def: SymbolDef = {
    id: symbolId(name), name: entry, refPrefix: reference.replace(/[\d?]+$/, '') || 'U', pins, shapes, source: 'kicad',
    defaultValue: prop(node, 'Value') ?? entry,
  };
  if (description) def.description = description;
  if (keywords.length) def.keywords = keywords;
  if (units > 1) def.units = units;
  if (power) def.power = true;
  if (hides(kid(drawn, 'pin_numbers')) || hides(kid(node, 'pin_numbers'))) def.hidePinNumbers = true;
  if (hides(kid(drawn, 'pin_names')) || hides(kid(node, 'pin_names'))) def.hidePinNames = true;
  if (footprint && footprint !== '~') def.defaultFootprint = footprint;
  return def;
}
