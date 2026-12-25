// A KiCad board file (.kicad_pcb) as a board of this program: parts with their
// footprints, tracks, vias, pours, the outline and the printing.
//
// Board coordinates are the same in both programs (millimetres, Y down,
// counter-clockwise angles); footprint.ts says what differs for parts. A KiCad
// board lies anywhere on its sheet of paper, so everything is moved to put the
// outline's top left corner at the origin, where boards made here are.
import type { Board, BoardComponent, BoardGraphic, CopperLayer, DesignRules, FootprintDef, FpGraphic, OutlinePath, PartInfo, Track, Via, Zone } from '../core/types';
import { outlineBBox, outlineToPoly, pointInPoly, polyArea } from '../core/geom';
import { uid } from '../core/ids';
import { DEFAULT_RULES } from '../core/project';
import { chainLoops } from '../pcb/dxf';
import { type Notes, readFootprint } from './footprint';
import { flag, kid, kids, num, points, str, type SxList } from './sexpr';
import { unescapeName } from './netNames';
import { arcPieces, arcThrough, bezier, bulgeOf, type Edge, oldArc, tidy } from './shapes';

export interface ReadBoard {
  board: Board;
  footprints: Record<string, FootprintDef>;
  title: string;
  /** KiCad's name of each footprint used ("Lib:Name") -> the ids it got here. */
  libIds: Map<string, string[]>;
  /** By reference: what the board knows about each pad's pin in the schematic. */
  pins: Map<string, { names: Record<string, string>; types: Record<string, string> }>;
}

const COPPER: CopperLayer[] = ['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu'];
const isCopper = (l: string | undefined): l is CopperLayer => COPPER.includes(l as CopperLayer);
const isRefText = (g: FpGraphic): boolean => g.kind === 'text' && g.layer === 'silk' && g.text.includes('%R');
const same = (a: number | undefined, b: number | undefined): boolean => Math.abs((a ?? 0) - (b ?? 0)) < 1e-3;

/** A real part named in the texts a KiCad part carries, as people set them up for ordering. */
export function partOf(fields: Record<string, string>): PartInfo | undefined {
  const pick = (...names: string[]): string | undefined => {
    for (const [k, v] of Object.entries(fields)) if (v && names.includes(k.toLowerCase().replace(/[\s_#.-]+/g, ''))) return v;
    return undefined;
  };
  const sku = pick('lcsc', 'lcscpart', 'lcscpartnumber', 'jlcpcb', 'jlcpcbpart', 'jlc');
  const mpn = pick('mpn', 'mfrpn', 'mfgpn', 'manufacturerpartnumber', 'partnumber', 'mfrpartnumber', 'manfpn');
  const manufacturer = pick('manufacturer', 'mfr', 'mfg', 'manf');
  if (!sku && !mpn) return undefined;
  const lcsc = sku && /^C\d+$/i.test(sku.trim()) ? sku.trim().toUpperCase() : undefined;
  return { ...(mpn ? { mpn } : {}), ...(manufacturer ? { manufacturer } : {}), ...(lcsc ? { supplier: 'LCSC', sku: lcsc } : {}) };
}

/** The most frequent of some numbers, or undefined when there are none. */
function usual(values: number[]): number | undefined {
  const count = new Map<number, number>();
  for (const v of values) count.set(v, (count.get(v) ?? 0) + 1);
  let best: number | undefined, most = 0;
  for (const [v, c] of count) if (c > most) [best, most] = [v, c];
  return best;
}

/** Design rules from a KiCad project file (.kicad_pro, which is JSON). Whatever it does not say stays as given. */
export function rulesFromPro(json: unknown, base: DesignRules): DesignRules {
  const at = (o: unknown, ...path: string[]): unknown => path.reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), o);
  const n = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
  const rules = at(json, 'board', 'design_settings', 'rules');
  const classes = at(json, 'net_settings', 'classes');
  const std = Array.isArray(classes) ? classes.find((c) => at(c, 'name') === 'Default') ?? classes[0] : undefined;
  const out = { ...base };
  out.clearance = n(at(std, 'clearance')) ?? n(at(rules, 'min_clearance')) ?? out.clearance;
  out.trackWidth = n(at(std, 'track_width')) ?? out.trackWidth;
  out.minTrackWidth = n(at(rules, 'min_track_width')) ?? out.minTrackWidth;
  out.viaDia = n(at(std, 'via_diameter')) ?? out.viaDia;
  out.viaDrill = n(at(std, 'via_drill')) ?? out.viaDrill;
  out.minDrill = n(at(rules, 'min_through_hole_diameter')) ?? out.minDrill;
  out.minAnnular = n(at(rules, 'min_via_annular_width')) ?? out.minAnnular;
  out.minHoleGap = n(at(rules, 'min_hole_to_hole')) ?? out.minHoleGap;
  out.edgeClearance = n(at(rules, 'min_copper_edge_clearance')) ?? out.edgeClearance;
  // A rule of this program can be no looser than the smallest thing it allows.
  out.minTrackWidth = Math.min(out.minTrackWidth, out.trackWidth);
  out.minDrill = Math.min(out.minDrill, out.viaDrill);
  return out;
}

export function readBoard(root: SxList, notes: Notes, pro?: unknown): ReadBoard {
  if (root[0] !== 'kicad_pcb') throw new Error('this is not a KiCad board file');
  const nets = new Map<number, string>();
  for (const n of kids(root, 'net')) nets.set(num(n, 1), str(n, 2) ?? '');
  // A net's name as it is meant, for everything that is on a net (pads, tracks, vias, pours) alike: KiCad writes
  // a stroke inside a name as {slash}; and a pin joined to nothing has a net of its own there, which is none here.
  const meant = (name: string): string => (name.startsWith('unconnected-') ? '' : unescapeName(name));
  /** The net an item is on: `(net 3)`, `(net 3 "GND")` or, in the newest files, `(net "GND")`. */
  const netOf = (item: SxList): string => {
    const n = kid(item, 'net');
    if (!n) return '';
    return meant(str(n, 2) ?? (/^\d+$/.test(str(n, 1) ?? '') ? nets.get(num(n, 1)) : str(n, 1)) ?? '');
  };

  const layerNames = kids(root, 'layers').flatMap((l) => l.slice(1)).map((l) => (Array.isArray(l) ? str(l, 1) : undefined)).filter((l): l is string => !!l && /\.Cu$/.test(l));
  const copperCount = layerNames.length || 2;
  if (copperCount > 4) notes.add(`copper layers beyond the four this program has (the board has ${copperCount})`);
  const copperLayers: 2 | 4 = copperCount > 2 ? 4 : 2;
  const has = (l: string | undefined): l is CopperLayer => isCopper(l) && (copperLayers === 4 || l === 'F.Cu' || l === 'B.Cu');

  // ------------------------------------------------------------------ parts
  const footprints: Record<string, FootprintDef> = {};
  const libIds = new Map<string, string[]>();
  const shapes = new Map<string, string>();
  const components: BoardComponent[] = [];
  const edges: Edge[] = [];
  const refs = new Set<string>();
  const pins: ReadBoard['pins'] = new Map();
  for (const node of [...kids(root, 'footprint'), ...kids(root, 'module')]) {
    const f = readFootprint(node, nets, notes);
    edges.push(...f.edges);
    // Parts of one kind share a footprint here; one that was changed on the board gets its own.
    const shape = JSON.stringify([f.def.pads, f.def.graphics.filter((g) => g.kind !== 'text'), f.def.smd]);
    const ids = libIds.get(f.name) ?? [];
    let id = ids.find((k) => shapes.get(k) === shape);
    if (!id) {
      id = `kicad:${f.name}${ids.length ? `#${ids.length + 1}` : ''}`;
      ids.push(id);
      libIds.set(f.name, ids);
      shapes.set(id, shape);
      const graphics = [...f.def.graphics];
      if (f.refText && !f.refText.hidden) graphics.push({ kind: 'text', layer: 'silk', text: '%R', x: f.refText.x, y: f.refText.y, size: f.refText.size, ...(f.refText.rot ? { rot: f.refText.rot } : {}) });
      footprints[id] = { ...f.def, id, graphics };
    }
    // The reference is what ties a part to the schematic, so every part needs one of its own.
    // "REF**" is what KiCad writes where a part was never given one.
    let ref = /^REF\**$/.test(f.ref.trim()) ? '' : f.ref.replace(/\*+$/, '').trim();
    if (!ref || refs.has(ref)) {
      const stem = ref.replace(/\d+$/, '') || (f.def.pads.some((k) => k.number) ? 'X' : 'H');
      let i = 1;
      while (refs.has(`${stem}${i}`)) i++;
      notes.add(ref ? 'parts with a reference another part has too, given a new one' : 'parts without a reference, given one', `${stem}${i}`);
      ref = `${stem}${i}`;
    }
    refs.add(ref);
    pins.set(ref, { names: f.pinNames, types: f.pinTypes });
    const padNets: Record<string, string> = {};
    for (const [pad, net] of Object.entries(f.padNets)) if (meant(net)) padNets[pad] = meant(net);
    const c: BoardComponent = { id: uid('bc'), ref, value: f.value, footprintId: id, x: f.x, y: f.y, rot: f.rot, side: f.side, padNets };
    if (f.locked) c.locked = true;
    if (f.dnp) c.dnp = true;
    const part = partOf(f.fields);
    if (part) c.part = part;
    // Labels are moved about on a finished board; the footprint keeps the place of the first part of its kind.
    const std = footprints[id].graphics.find(isRefText) as Extract<FpGraphic, { kind: 'text' }> | undefined;
    const own = f.refText;
    if (!own || own.hidden) {
      if (std) c.label = { hidden: true };
    } else if (!std || !same(std.x, own.x) || !same(std.y, own.y) || !same(std.rot, own.rot) || !same(std.size, own.size)) {
      c.label = { x: own.x, y: own.y, rot: own.rot, size: own.size, fixed: true };
    }
    components.push(c);
  }

  // ----------------------------------------------------------------- copper
  const tracks: Track[] = [];
  let lostTracks = 0;
  const track = (net: string, layer: string | undefined, width: number, x1: number, y1: number, x2: number, y2: number): void => {
    if (!has(layer)) {
      lostTracks++;
      return;
    }
    if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) return;
    tracks.push({ id: uid('t'), net, layer, width, x1, y1, x2, y2 });
  };
  for (const s of kids(root, 'segment')) {
    const a = kid(s, 'start'), b = kid(s, 'end');
    track(netOf(s), str(kid(s, 'layer'), 1), num(kid(s, 'width'), 1, 0.25), num(a, 1), num(a, 2), num(b, 1), num(b, 2));
  }
  // A track that curves: straight pieces close enough that nothing sees the difference.
  for (const s of kids(root, 'arc')) {
    const a = kid(s, 'start'), m = kid(s, 'mid'), b = kid(s, 'end');
    const [sx, sy, ex, ey] = [num(a, 1), num(a, 2), num(b, 1), num(b, 2)];
    const arc = m ? arcThrough(sx, sy, num(m, 1), num(m, 2), ex, ey) : null;
    const pts = arc ? arcPieces(sx, sy, ex, ey, arc) : [sx, sy, ex, ey];
    for (let i = 0; i + 3 < pts.length; i += 2) track(netOf(s), str(kid(s, 'layer'), 1), num(kid(s, 'width'), 1, 0.25), pts[i], pts[i + 1], pts[i + 2], pts[i + 3]);
  }
  if (lostTracks) notes.add('tracks on layers this program does not have', `${lostTracks}`);

  const vias: Via[] = [];
  for (const v of kids(root, 'via')) {
    const kind = str(v, 1);
    const span = (kid(v, 'layers') ?? []).slice(1);
    if (kind === 'blind' || kind === 'micro' || kind === 'buried' || (span.length === 2 && !(span.includes('F.Cu') && span.includes('B.Cu')))) notes.add('vias that do not go through the whole board, taken as going through');
    const at = kid(v, 'at');
    vias.push({ id: uid('v'), net: netOf(v), x: num(at, 1), y: num(at, 2), dia: num(kid(v, 'size'), 1, 0.6), drill: num(kid(v, 'drill'), 1, 0.3) });
  }

  const zones: Zone[] = [];
  for (const z of kids(root, 'zone')) {
    const outlines = kids(z, 'polygon');
    const pts = points(outlines[0]);
    if (pts.length < 6) continue;
    if (outlines.length > 1) notes.add('pours drawn with holes or in several pieces, read as their first outline');
    // KiCad keeps the widening of a track where it meets a pad as a tiny pour of its own.
    if (kid(kid(z, 'attr'), 'teardrop')) {
      notes.add('teardrops (the widening of a track where it meets a pad or a via), left out');
      continue;
    }
    const keep = kid(z, 'keepout');
    if (keep) {
      const no = (what: string): boolean => str(kid(keep, what), 1) === 'not_allowed';
      if (no('copperpour') || no('tracks')) zones.push({ id: uid('z'), net: '', layer: 'F.Cu', pts, keepout: true });
      else notes.add('areas that only keep parts or vias out, left out');
      continue;
    }
    const net = meant(str(kid(z, 'net_name'), 1) ?? '') || netOf(z);
    const named = [...(kid(z, 'layer') ?? []).slice(1), ...(kid(z, 'layers') ?? []).slice(1)].filter((l): l is string => typeof l === 'string');
    const on = named.some((l) => l === '*.Cu' || l === 'F&B.Cu') ? COPPER.filter(has) : named.filter(has);
    if (!net) {
      notes.add('pours that belong to no net, left out');
      continue;
    }
    if (!on.length) {
      notes.add('pours on layers this program does not have');
      continue;
    }
    const join = kid(z, 'connect_pads');
    const word = str(join, 1);
    const relief: Zone['relief'] = word === 'yes' || word === 'full' || word === 'no' ? 'none' : word === 'thru_hole_only' ? 'through-hole' : 'all';
    if (word === 'no') notes.add('pours set not to join their pads, which here are joined');
    const clearance = num(kid(join, 'clearance'), 1, 0);
    for (const layer of on) zones.push({ id: uid('z'), net, layer, pts: [...pts], relief, ...(clearance > 0 ? { clearance } : {}) });
  }

  // ------------------------------------------------- outline and printing
  const graphics: BoardGraphic[] = [];
  let lostDrawings = 0;
  for (const g of root) {
    if (!Array.isArray(g) || typeof g[0] !== 'string' || !g[0].startsWith('gr_')) continue;
    const layer = str(kid(g, 'layer'), 1);
    const silk = layer === 'F.SilkS' || layer === 'B.SilkS' ? layer : null;
    const edge = layer === 'Edge.Cuts';
    if (!silk && !edge) {
      if (isCopper(layer)) lostDrawings++;
      continue;
    }
    const width = num(kid(kid(g, 'stroke'), 'width'), 1, num(kid(g, 'width'), 1, 0.15)) || 0.15;
    const s = kid(g, 'start'), e = kid(g, 'end'), c = kid(g, 'center'), m = kid(g, 'mid');
    const run = (pts: number[], closed = false): void => {
      const n = pts.length / 2;
      for (let i = 0; i < (closed ? n : n - 1); i++) {
        const j = (i + 1) % n;
        const [x1, y1, x2, y2] = [pts[i * 2], pts[i * 2 + 1], pts[j * 2], pts[j * 2 + 1]];
        if (edge) edges.push({ x1, y1, x2, y2, bulge: 0 });
        else if (silk) graphics.push({ id: uid('g'), kind: 'line', layer: silk, x1, y1, x2, y2, width });
      }
    };
    if (g[0] === 'gr_line') run([num(s, 1), num(s, 2), num(e, 1), num(e, 2)]);
    else if (g[0] === 'gr_rect') run([num(s, 1), num(s, 2), num(e, 1), num(s, 2), num(e, 1), num(e, 2), num(s, 1), num(e, 2)], true);
    else if (g[0] === 'gr_poly') run(points(g), true);
    else if (g[0] === 'gr_curve') run(bezier(points(g)));
    else if (g[0] === 'gr_circle') {
      const cx = num(c, 1), cy = num(c, 2), r = Math.hypot(num(e, 1) - cx, num(e, 2) - cy);
      if (edge) edges.push({ x1: cx - r, y1: cy, x2: cx + r, y2: cy, bulge: 1 }, { x1: cx + r, y1: cy, x2: cx - r, y2: cy, bulge: 1 });
      else if (silk && r > 0) graphics.push({ id: uid('g'), kind: 'circle', layer: silk, cx, cy, r, width });
    } else if (g[0] === 'gr_arc') {
      let p: number[];
      if (m) p = [num(s, 1), num(s, 2), num(m, 1), num(m, 2), num(e, 1), num(e, 2)];
      else {
        const o = oldArc(num(s, 1), num(s, 2), num(e, 1), num(e, 2), num(kid(g, 'angle'), 1));
        p = [num(e, 1), num(e, 2), o.mx, o.my, o.ex, o.ey];
      }
      const arc = arcThrough(p[0], p[1], p[2], p[3], p[4], p[5]);
      if (!arc) run([p[0], p[1], p[4], p[5]]);
      else if (edge) edges.push({ x1: p[0], y1: p[1], x2: p[4], y2: p[5], bulge: bulgeOf(arc) });
      else run(arcPieces(p[0], p[1], p[4], p[5], arc, 0.02));
    } else if (g[0] === 'gr_text' && silk) {
      const at = kid(g, 'at'), fx = kid(g, 'effects');
      const text = str(g, 1) ?? '';
      if (text.trim() && !flag(g, 'hide', 2) && !flag(fx, 'hide')) {
        const rot = num(at, 3);
        graphics.push({ id: uid('g'), kind: 'text', layer: silk, x: num(at, 1), y: num(at, 2), text, size: num(kid(kid(fx, 'font'), 'size'), 1, 1) || 1, ...(rot ? { rot } : {}) });
      }
    }
  }
  if (lostDrawings) notes.add('shapes drawn in copper by hand, left out', `${lostDrawings}`);

  const warnings: string[] = [];
  const paths = chainLoops(edges, 0.01, warnings).map((loop): OutlinePath => ({ pts: loop.map((e) => (Math.abs(e.bulge) > 1e-9 ? { x: e.x1, y: e.y1, bulge: e.bulge } : { x: e.x1, y: e.y1 })) }));
  if (warnings.length) notes.add('lines of the board edge that do not close into a shape, left out');
  const measured = paths.map((p) => ({ p, poly: outlineToPoly(p, 0.01) })).map((k) => ({ ...k, area: Math.abs(polyArea(k.poly)) })).filter((k) => k.area > 1e-6).sort((a, b) => b.area - a.area);
  let outline: OutlinePath;
  const cutouts: OutlinePath[] = [];
  if (measured.length) {
    outline = measured[0].p;
    for (const k of measured.slice(1)) {
      if (pointInPoly(k.poly[0], k.poly[1], measured[0].poly)) cutouts.push(k.p);
      else notes.add('closed shapes on the edge layer outside the board, left out');
    }
  } else {
    // No edge drawn: a rectangle round everything, so that there is a board to work on.
    const xs: number[] = [], ys: number[] = [];
    for (const c of components) {
      xs.push(c.x);
      ys.push(c.y);
    }
    for (const t of tracks) {
      xs.push(t.x1, t.x2);
      ys.push(t.y1, t.y2);
    }
    for (const z of zones) for (let i = 0; i < z.pts.length; i += 2) {
      xs.push(z.pts[i]);
      ys.push(z.pts[i + 1]);
    }
    const [x1, y1, x2, y2] = xs.length ? [Math.min(...xs) - 5, Math.min(...ys) - 5, Math.max(...xs) + 5, Math.max(...ys) + 5] : [0, 0, 50, 40];
    outline = { pts: [{ x: x1, y: y1 }, { x: x2, y: y1 }, { x: x2, y: y2 }, { x: x1, y: y2 }] };
    notes.add('no board edge was drawn: a rectangle round everything stands in for it');
  }

  // ------------------------------------------------- to this program's origin
  const bb = outlineBBox(outline);
  const dx = -bb.x1, dy = -bb.y1;
  const mx = (v: number): number => tidy(v + dx), my = (v: number): number => tidy(v + dy);
  const moved = (p: OutlinePath): OutlinePath => ({ pts: p.pts.map((v) => (v.bulge ? { x: mx(v.x), y: my(v.y), bulge: v.bulge } : { x: mx(v.x), y: my(v.y) })) });
  const flat = (pts: number[]): number[] => pts.map((v, i) => (i % 2 ? my(v) : mx(v)));
  for (const c of components) [c.x, c.y] = [mx(c.x), my(c.y)];
  for (const t of tracks) [t.x1, t.y1, t.x2, t.y2] = [mx(t.x1), my(t.y1), mx(t.x2), my(t.y2)];
  for (const v of vias) [v.x, v.y] = [mx(v.x), my(v.y)];
  for (const z of zones) z.pts = flat(z.pts);
  for (const g of graphics) {
    if (g.kind === 'line') [g.x1, g.y1, g.x2, g.y2] = [mx(g.x1), my(g.y1), mx(g.x2), my(g.y2)];
    else if (g.kind === 'circle') [g.cx, g.cy] = [mx(g.cx), my(g.cy)];
    else [g.x, g.y] = [mx(g.x), my(g.y)];
  }

  // ------------------------------------------------------------------ rules
  let rules: DesignRules = { ...DEFAULT_RULES, netWidths: {} };
  // Boards from KiCad 5 carry their rules themselves.
  const old = kids(root, 'net_class').find((k) => str(k, 1) === 'Default') ?? kids(root, 'net_class')[0];
  if (old) {
    const n = (name: string, fallback: number): number => num(kid(old, name), 1, fallback) || fallback;
    rules = { ...rules, clearance: n('clearance', rules.clearance), trackWidth: n('trace_width', rules.trackWidth), viaDia: n('via_dia', rules.viaDia), viaDrill: n('via_drill', rules.viaDrill) };
  }
  if (pro) rules = rulesFromPro(pro, rules);
  else {
    const w = usual(tracks.map((t) => t.width)), d = usual(vias.map((v) => v.dia)), h = usual(vias.map((v) => v.drill));
    if (!old && w) rules.trackWidth = w;
    if (!old && d && h) [rules.viaDia, rules.viaDrill] = [d, h];
  }
  // What is on the board already must not break the rules it is checked by.
  if (tracks.length) rules.minTrackWidth = Math.min(rules.minTrackWidth, ...tracks.map((t) => t.width));
  if (vias.length) rules.minDrill = Math.min(rules.minDrill, ...vias.map((v) => v.drill));
  rules.minTrackWidth = Math.min(rules.minTrackWidth, rules.trackWidth);

  const thickness = num(kid(kid(root, 'general'), 'thickness'), 1, 1.6) || 1.6;
  const title = str(kid(kid(root, 'title_block'), 'title'), 1) ?? '';
  return {
    board: { outline: moved(outline), cutouts: cutouts.map(moved), thickness, copperLayers, components, tracks, vias, zones, graphics, rules },
    footprints, title, libIds, pins,
  };
}
