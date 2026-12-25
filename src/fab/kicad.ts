// Writes the board as a KiCad .kicad_pcb file (the KiCad 7 format, which
// KiCad 7, 8 and 9 all open), so a design is never locked into this tool.
//
// KiCad board space is millimetres with Y down and counter-clockwise positive
// rotation, the same as ours, so coordinates carry over unchanged. Pad
// positions are footprint-local; a pad's angle in the file is absolute
// (footprint angle plus its own). A part on the back is written the way KiCad
// keeps one: flipped top to bottom (every Y of the footprint negated), turned
// half a turn more than here, its layers swapped to the back. That is the same
// place: (x, -y) turned by r + 180 is where (-x, y) turned by r is, which is
// how this program puts a part on the back (geom.fpToWorld). KiCad compares a
// part on the board with its footprint in the library, and finds the two alike
// only when the part is written its way.
import type { BoardComponent, FootprintDef, FpGraphic, OutlinePath, Pad, Project } from '../core/types';
import { arcFromBulge, normDeg, rotatePt } from '../core/geom';
import { placedGraphics } from '../core/labels';
import { copperLayers, isSlot } from '../core/shapes';
import { keepoutAreas } from '../core/keepout';
import { findFootprint } from '../library';
import { footprintName, LIB, symbolPaths } from '../kicad/ids';
import { type KicadNets, kicadNetNames } from '../kicad/netNames';
import { datasheetOf, partFields, plainNames } from '../kicad/writeSchematic';

const n = (v: number): string => {
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) ? '0' : String(r);
};
const q = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')}"`;

/** Deterministic UUIDs, so exporting the same board twice gives the same file. */
function uuidMaker(): () => string {
  let i = 0;
  return () => {
    const h = (++i).toString(16).padStart(12, '0');
    return `00000000-0000-4000-8000-${h}`;
  };
}

const LAYER_TABLE: [number, string, string, string?][] = [
  [0, 'F.Cu', 'signal'], [1, 'In1.Cu', 'signal'], [2, 'In2.Cu', 'signal'], [31, 'B.Cu', 'signal'],
  [32, 'B.Adhes', 'user', 'B.Adhesive'], [33, 'F.Adhes', 'user', 'F.Adhesive'],
  [34, 'B.Paste', 'user'], [35, 'F.Paste', 'user'],
  [36, 'B.SilkS', 'user', 'B.Silkscreen'], [37, 'F.SilkS', 'user', 'F.Silkscreen'],
  [38, 'B.Mask', 'user'], [39, 'F.Mask', 'user'],
  [40, 'Dwgs.User', 'user', 'User.Drawings'], [41, 'Cmts.User', 'user', 'User.Comments'],
  [42, 'Eco1.User', 'user', 'User.Eco1'], [43, 'Eco2.User', 'user', 'User.Eco2'],
  [44, 'Edge.Cuts', 'user'], [45, 'Margin', 'user'],
  [46, 'B.CrtYd', 'user', 'B.Courtyard'], [47, 'F.CrtYd', 'user', 'F.Courtyard'],
  [48, 'B.Fab', 'user'], [49, 'F.Fab', 'user'],
];

const stroke = (w: number): string => `(stroke (width ${n(w)}) (type solid))`;

/** Start, middle and end points of an arc given as centre, radius and angles (degrees, counter-clockwise on screen). */
function arcPoints(cx: number, cy: number, r: number, a0: number, a1: number, map: (x: number, y: number) => [number, number]): string {
  let sweep = (((a1 - a0) % 360) + 360) % 360;
  if (sweep === 0) sweep = 360;
  const at = (a: number) => {
    const p = rotatePt(r, 0, a);
    return map(cx + p.x, cy + p.y);
  };
  const [sx, sy] = at(a0), [mx, my] = at(a0 + sweep / 2), [ex, ey] = at(a0 + sweep);
  return `(start ${n(sx)} ${n(sy)}) (mid ${n(mx)} ${n(my)}) (end ${n(ex)} ${n(ey)})`;
}

function outlineItems(path: OutlinePath, uuid: () => string): string[] {
  const out: string[] = [];
  const pts = path.pts;
  const w = 0.1;
  // A two-vertex outline whose edges are both half circles is a circle.
  if (pts.length === 2 && Math.abs(Math.abs(pts[0].bulge ?? 0) - 1) < 1e-6 && Math.abs(Math.abs(pts[1].bulge ?? 0) - 1) < 1e-6) {
    const cx = (pts[0].x + pts[1].x) / 2, cy = (pts[0].y + pts[1].y) / 2;
    out.push(`  (gr_circle (center ${n(cx)} ${n(cy)}) (end ${n(pts[0].x)} ${n(pts[0].y)}) ${stroke(w)} (fill none) (layer "Edge.Cuts") (tstamp ${uuid()}))`);
    return out;
  }
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const bulge = a.bulge ?? 0;
    if (Math.abs(bulge) < 1e-9) {
      out.push(`  (gr_line (start ${n(a.x)} ${n(a.y)}) (end ${n(b.x)} ${n(b.y)}) ${stroke(w)} (layer "Edge.Cuts") (tstamp ${uuid()}))`);
    } else {
      const arc = arcFromBulge(a.x, a.y, b.x, b.y, bulge);
      const mid = arc.a0 + arc.sweep / 2;
      const mx = arc.cx + arc.r * Math.cos(mid), my = arc.cy + arc.r * Math.sin(mid);
      out.push(`  (gr_arc (start ${n(a.x)} ${n(a.y)}) (mid ${n(mx)} ${n(my)}) (end ${n(b.x)} ${n(b.y)}) ${stroke(w)} (layer "Edge.Cuts") (tstamp ${uuid()}))`);
    }
  }
  return out;
}

/** What the schematic knows about a part that the board has to say too: where its symbol is, and the fields of the part. */
interface FromSchematic {
  path?: string;
  fields: Map<string, string>;
}

function footprintBlock(c: BoardComponent, fp: FootprintDef, netOf: (pad: Pad) => string, netCode: Map<string, number>, layerCount: 2 | 4, uuid: () => string, sch: FromSchematic | undefined): string[] {
  const bottom = c.side === 'bottom';
  const side = bottom ? 'B' : 'F';
  // A part on the back: flipped top to bottom, and turned half a turn more.
  const map = (x: number, y: number): [number, number] => (bottom ? [x, -y] : [x, y]);
  const at = (x: number, y: number): string => `${n(map(x, y)[0])} ${n(map(x, y)[1])}`;
  const la = (deg: number) => (bottom ? -deg : deg);
  const turn = c.rot + (bottom ? 180 : 0);
  const layerOf = (l: FpGraphic['layer']) => `${side}.${l === 'silk' ? 'SilkS' : l === 'fab' ? 'Fab' : 'CrtYd'}`;
  const textFx = (size: number) => `(effects (font (size ${n(size)} ${n(size)}) (thickness ${n(size * 0.15)}))${bottom ? ' (justify mirror)' : ''})`;
  const out: string[] = [];
  out.push(`  (footprint ${q(`${LIB}:${footprintName(fp)}`)} (layer "${side}.Cu")`);
  out.push(`    (tstamp ${uuid()})`);
  // The part's symbol in the schematic written by kicad/writeSchematic.ts: with it KiCad's
  // "Update PCB from schematic" finds this footprint again instead of adding a second one.
  if (sch?.path) out.push(`    (path ${q(sch.path)})`);
  // The fields of the part as the schematic has them: KiCad compares the two.
  for (const [k, v] of sch?.fields ?? []) out.push(`    (property ${q(k)} ${q(v)})`);
  out.push(`    (at ${n(c.x)} ${n(c.y)}${normDeg(turn) ? ` ${n(normDeg(turn))}` : ''})`);
  if (fp.description) out.push(`    (descr ${q(fp.description)})`);
  out.push(`    (attr ${fp.smd ? 'smd' : 'through_hole'}${c.dnp ? ' dnp' : ''})`);

  let hasRef = false, hasVal = false;
  for (const g of placedGraphics(c, fp)) {
    const layer = layerOf(g.layer);
    if (g.kind === 'text') {
      const isRef: boolean = g.text.includes('%R') && !hasRef;
      const isVal: boolean = !isRef && g.text.includes('%V') && !hasVal;
      const kind = isRef ? 'reference' : isVal ? 'value' : 'user';
      hasRef ||= isRef;
      hasVal ||= isVal;
      const text = g.text.replace(/%R/g, () => c.ref).replace(/%V/g, () => c.value);
      // Text angles in the file are absolute, like pad angles.
      const angle = normDeg(turn + la(g.rot ?? 0));
      out.push(`    (fp_text ${kind} ${q(text)} (at ${at(g.x, g.y)}${angle ? ` ${n(angle)}` : ''}) (layer "${layer}") ${textFx(g.size)} (tstamp ${uuid()}))`);
    } else if (g.kind === 'line') {
      out.push(`    (fp_line (start ${at(g.x1, g.y1)}) (end ${at(g.x2, g.y2)}) ${stroke(g.width)} (layer "${layer}") (tstamp ${uuid()}))`);
    } else if (g.kind === 'circle') {
      const [cx, cy] = map(g.cx, g.cy);
      out.push(`    (fp_circle (center ${n(cx)} ${n(cy)}) (end ${n(cx + g.r)} ${n(cy)}) ${stroke(g.width)} (fill ${g.fill ? 'solid' : 'none'}) (layer "${layer}") (tstamp ${uuid()}))`);
    } else if (g.kind === 'arc') {
      // Flipping reverses the direction of travel; arcPoints maps each point through `map`.
      out.push(`    (fp_arc ${arcPoints(g.cx, g.cy, g.r, g.a0, g.a1, map)} ${stroke(g.width)} (layer "${layer}") (tstamp ${uuid()}))`);
    } else {
      const xy: string[] = [];
      for (let i = 0; i < g.pts.length; i += 2) xy.push(`(xy ${at(g.pts[i], g.pts[i + 1])})`);
      out.push(`    (fp_poly (pts ${xy.join(' ')}) ${stroke(g.width)} (fill ${g.fill ? 'solid' : 'none'}) (layer "${layer}") (tstamp ${uuid()}))`);
    }
  }
  // KiCad expects every footprint to carry a reference and a value.
  if (!hasRef) out.push(`    (fp_text reference ${q(c.ref)} (at 0 0) (layer "${side}.SilkS") hide ${textFx(1)} (tstamp ${uuid()}))`);
  if (!hasVal) out.push(`    (fp_text value ${q(c.value)} (at 0 0) (layer "${side}.Fab") hide ${textFx(1)} (tstamp ${uuid()}))`);

  void layerCount;
  for (const pad of fp.pads) out.push(padLine(pad, side, at, normDeg(turn + la(pad.rot ?? 0)), netOf(pad), netCode, uuid));
  out.push('  )');
  return out;
}

/** One pad. `at` writes a point of the footprint as the file has it (flipped for a part on the back); `angle` is the pad's angle on the board. */
function padLine(pad: Pad, side: 'F' | 'B', at: (x: number, y: number) => string, angle: number, net: string, netCode: Map<string, number>, uuid: () => string): string {
  const type = pad.type === 'smd' ? 'smd' : pad.type === 'thru' ? 'thru_hole' : 'np_thru_hole';
  const shape = pad.shape === 'rect' ? 'rect' : pad.shape === 'roundrect' ? 'roundrect' : pad.shape === 'oval' ? 'oval' : 'circle';
  const size = pad.shape === 'circle' ? `${n(Math.min(pad.w, pad.h))} ${n(Math.min(pad.w, pad.h))}` : `${n(pad.w)} ${n(pad.h)}`;
  // KiCad places a pad by its hole and says how far the copper is set off from it; here it is the other way round.
  const hx = pad.type !== 'smd' && pad.drill ? pad.holeX ?? 0 : 0, hy = pad.type !== 'smd' && pad.drill ? pad.holeY ?? 0 : 0;
  const hole = rotatePt(hx, hy, pad.rot ?? 0);
  // The copper lies as far from the hole as the hole from the copper, the other way; in the pad's own frame, which flips with the part.
  const offset = hx || hy ? ` (offset ${at(-hx, -hy)})` : '';
  let s = `    (pad ${q(pad.number)} ${type} ${shape} (at ${at(pad.x + hole.x, pad.y + hole.y)}${angle ? ` ${n(angle)}` : ''}) (size ${size})`;
  if (pad.type !== 'smd' && pad.drill) {
    if (isSlot(pad)) {
      // The slot runs along the pad's longer side.
      const [dx, dy] = pad.h >= pad.w ? [pad.drill, pad.slotLength!] : [pad.slotLength!, pad.drill];
      s += ` (drill oval ${n(dx)} ${n(dy)}${offset})`;
    } else s += ` (drill ${n(pad.drill)}${offset})`;
  }
  if (pad.type === 'smd') s += ` (layers "${side}.Cu"${pad.noPaste ? '' : ` "${side}.Paste"`} "${side}.Mask")`;
  else s += ' (layers "*.Cu" "*.Mask")';
  if (pad.shape === 'roundrect') s += ` (roundrect_rratio ${n(pad.rratio ?? 0.25)})`;
  if (net && netCode.has(net)) s += ` (net ${netCode.get(net)} ${q(net)})`;
  return `${s} (tstamp ${uuid()}))`;
}

export interface KicadExport {
  content: string;
  warnings: string[];
}

/**
 * A footprint as a file of a KiCad footprint library (.kicad_mod): what the board holds for a part
 * of that footprint lying unturned on the top side, without its nets. KiCad compares the two, so
 * both are made by the same code.
 */
export function kicadFootprintFile(fp: FootprintDef): string {
  const uuid = uuidMaker();
  const part: BoardComponent = { id: 'library', ref: 'REF**', value: footprintName(fp), footprintId: fp.id, x: 0, y: 0, rot: 0, side: 'top', padNets: {} };
  const lines = footprintBlock(part, fp, () => '', new Map(), 2, uuid, undefined);
  // In a library the footprint goes by its bare name, says which format it is in, and has no place.
  lines[0] = `(footprint ${q(footprintName(fp))} (version 20221018) (generator circuit_studio) (layer "F.Cu")`;
  return `${lines.filter((l) => !/^ {4}\(at 0 0\)$/.test(l)).map((l) => l.replace(/^ {2}/, '')).join('\n')}\n`;
}

export function exportKicadPcb(project: Project): KicadExport {
  const board = project.board;
  const uuid = uuidMaker();
  const warnings: string[] = [];
  const layers = copperLayers(board.copperLayers);
  const paths = symbolPaths(project);
  // Nets go by the names KiCad gives them in the schematic this program writes for it, so that
  // KiCad finds board and schematic in agreement. A pad of a pin that is joined to nothing has a
  // net of its own there.
  const nets: KicadNets = kicadNetNames(project, plainNames(project));
  const padNet = (c: BoardComponent, pad: Pad): string => (pad.type === 'npth' ? '' : c.padNets[pad.number] ? nets.name(c.padNets[pad.number]) : nets.lone(c.ref, pad.number) ?? '');
  const fields = new Map<string, Map<string, string>>();
  for (const sheet of project.sheets) {
    for (const sc of sheet.components) {
      if (fields.has(sc.ref)) continue;
      const sheet = datasheetOf(sc);
      fields.set(sc.ref, new Map([...(sheet ? [['Datasheet', sheet] as [string, string]] : []), ...partFields(sc)]));
    }
  }

  // Net table: 0 is "no net".
  const names = new Set<string>();
  for (const c of board.components) {
    const fp = findFootprint(project, c.footprintId);
    for (const pad of fp?.pads ?? []) if (padNet(c, pad)) names.add(padNet(c, pad));
  }
  for (const t of board.tracks) if (t.net) names.add(nets.name(t.net));
  for (const v of board.vias) if (v.net) names.add(nets.name(v.net));
  for (const z of board.zones) if (z.net) names.add(nets.name(z.net));
  const sorted = [...names].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const netCode = new Map<string, number>(sorted.map((name, i) => [name, i + 1]));

  const out: string[] = [];
  out.push('(kicad_pcb (version 20221018) (generator circuit_studio)');
  out.push(`  (general (thickness ${n(board.thickness)}))`);
  out.push('  (paper "A4")');
  out.push(`  (title_block (title ${q(project.name)}))`);
  out.push('  (layers');
  for (const [id, name, kind, alias] of LAYER_TABLE) {
    if ((name === 'In1.Cu' || name === 'In2.Cu') && board.copperLayers !== 4) continue;
    out.push(`    (${id} "${name}" ${kind}${alias ? ` "${alias}"` : ''})`);
  }
  out.push('  )');
  out.push('  (setup (pad_to_mask_clearance 0.05))');
  out.push('  (net 0 "")');
  for (const [name, code] of netCode) out.push(`  (net ${code} ${q(name)})`);

  for (const c of board.components) {
    const fp = findFootprint(project, c.footprintId);
    if (!fp) {
      warnings.push(`${c.ref}: footprint "${c.footprintId}" has no definition and was left out.`);
      continue;
    }
    out.push(...footprintBlock(c, fp, (pad) => padNet(c, pad), netCode, board.copperLayers, uuid, fields.has(c.ref) ? { path: paths.get(c.ref), fields: fields.get(c.ref)! } : undefined));
  }

  if (board.outline.pts.length >= 2) out.push(...outlineItems(board.outline, uuid));
  else warnings.push('The board has no outline.');
  for (const cut of board.cutouts) if (cut.pts.length >= 2) out.push(...outlineItems(cut, uuid));

  for (const g of board.graphics) {
    if (g.kind === 'line') out.push(`  (gr_line (start ${n(g.x1)} ${n(g.y1)}) (end ${n(g.x2)} ${n(g.y2)}) ${stroke(g.width)} (layer "${g.layer}") (tstamp ${uuid()}))`);
    else if (g.kind === 'circle') out.push(`  (gr_circle (center ${n(g.cx)} ${n(g.cy)}) (end ${n(g.cx + g.r)} ${n(g.cy)}) ${stroke(g.width)} (fill none) (layer "${g.layer}") (tstamp ${uuid()}))`);
    else {
      const mirror = g.layer === 'B.SilkS' ? ' (justify mirror)' : '';
      out.push(`  (gr_text ${q(g.text)} (at ${n(g.x)} ${n(g.y)}${g.rot ? ` ${n(normDeg(g.rot))}` : ''}) (layer "${g.layer}") (effects (font (size ${n(g.size)} ${n(g.size)}) (thickness ${n(g.size * 0.15)}))${mirror}) (tstamp ${uuid()}))`);
    }
  }

  let stray = 0;
  for (const t of board.tracks) {
    if (!layers.includes(t.layer)) {
      stray++;
      continue;
    }
    out.push(`  (segment (start ${n(t.x1)} ${n(t.y1)}) (end ${n(t.x2)} ${n(t.y2)}) (width ${n(t.width)}) (layer "${t.layer}") (net ${netCode.get(nets.name(t.net)) ?? 0}) (tstamp ${uuid()}))`);
  }
  if (stray) warnings.push(`${stray} track(s) on layers this board does not have were left out.`);
  for (const v of board.vias) {
    out.push(`  (via (at ${n(v.x)} ${n(v.y)}) (size ${n(v.dia)}) (drill ${n(v.drill)}) (layers "F.Cu" "B.Cu") (net ${netCode.get(nets.name(v.net)) ?? 0}) (tstamp ${uuid()}))`);
  }

  for (const area of keepoutAreas(project)) {
    const xy: string[] = [];
    for (let i = 0; i < area.pts.length; i += 2) xy.push(`(xy ${n(area.pts[i])} ${n(area.pts[i + 1])})`);
    out.push(`  (zone (net 0) (net_name "") (layers ${layers.map((l) => `"${l}"`).join(' ')}) (tstamp ${uuid()}) (hatch edge 0.5)`);
    out.push('    (connect_pads (clearance 0))');
    out.push('    (min_thickness 0.25) (filled_areas_thickness no)');
    out.push('    (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))');
    out.push('    (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))');
    out.push(`    (polygon (pts ${xy.join(' ')}))`);
    out.push('  )');
  }

  for (const z of board.zones) {
    if (z.keepout || !layers.includes(z.layer) || z.pts.length < 6) continue;
    const xy: string[] = [];
    for (let i = 0; i < z.pts.length; i += 2) xy.push(`(xy ${n(z.pts[i])} ${n(z.pts[i + 1])})`);
    const clearance = z.clearance ?? board.rules.clearance;
    out.push(`  (zone (net ${netCode.get(nets.name(z.net)) ?? 0}) (net_name ${q(nets.name(z.net))}) (layer "${z.layer}") (tstamp ${uuid()}) (hatch edge 0.5)`);
    // "yes" is a solid connection; without a word KiCad gives every pad relief spokes.
    const join = z.relief === 'none' ? ' yes' : z.relief === 'all' ? '' : ' thru_hole_only';
    out.push(`    (connect_pads${join} (clearance ${n(clearance)}))`);
    out.push(`    (min_thickness ${n(Math.max(board.rules.minTrackWidth, 0.15))}) (filled_areas_thickness no)`);
    out.push('    (fill yes (thermal_gap 0.25) (thermal_bridge_width 0.5))');
    out.push(`    (polygon (pts ${xy.join(' ')}))`);
    out.push('  )');
  }
  if (board.zones.some((z) => !z.keepout)) warnings.push('Copper pours are exported as outlines: press B in KiCad to fill them.');
  out.push(')');
  return { content: out.join('\n') + '\n', warnings };
}
