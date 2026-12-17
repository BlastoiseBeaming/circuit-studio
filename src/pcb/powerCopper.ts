// Finishes the copper of switching regulators once everything is routed.
//
// The router lays the tracks that carry a regulator's current at a moderate width,
// which keeps its options open. When the routing stands, those tracks are widened
// as far as their neighbours allow, and the ground pads of the parts that handle
// the chopped current get vias of their own straight down to the ground plane, so
// that the current returns right below the path it came.
//
// Neither step may cost anything: whatever would break a clearance rule is left
// out, and if a pour came apart because of it, the step is taken back.
import type { CopperLayer, Project, Track, Via, Zone } from '../core/types';
import { outlineToPoly, pointInPoly, pointPolyEdgeDist, polyArea } from '../core/geom';
import { type Prim, copperLayers, padHole, primBBox, primGap, primPointGap, trackPrim, viaPrim } from '../core/shapes';
import { analyzeConnectivity, copperItems, type CopperItem, type RatLine } from '../core/board';
import { boardHoles } from '../core/drc';
import { keepoutAreas, reachesInto } from '../core/keepout';
import { pointInFill, zoneFills } from '../core/zones';
import { faradsOf, findSwitchers, powerNets, type Switcher } from '../core/switcher';
import { findFootprint } from '../library';
import type { AutorouteResult } from './autoroute';

/** Width the router gives the tracks that carry a regulator's current, mm. */
export const POWER_WIDTH = 0.5;
/** Widths tried afterwards, widest first. 1 mm of outer copper carries about 2.4 A at a 10 degree rise. */
const WIDER = [1, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3];
/** A ground via counts as a pad's own when it is no further from it than this. */
const VIA_REACH = 1.2;
/** Gap between a solder pad and the via beside it, so that solder stays on the pad. */
const VIA_GAP = 0.1;
/** Below this a pad belongs to a fine-pitch chip, which takes little current per pin. */
const FINE = 0.45;
const BULK = 0.9e-6;
/** Smallest piece of pour that is worth a ground via, mm2. */
const PLANE = 20;

/**
 * Tells whether a pad handles the load current of one of these regulators: it
 * belongs to its power parts, or to something the current comes from or goes to
 * (a connector, a fuse, a bead, another regulator).
 */
export function powerPads(project: Project, switchers: Switcher[]): (net: string, label: string) => boolean {
  const nets = new Map<string, Set<string>>(); // net -> labels of the regulator's own power pads
  const chips = new Set(switchers.map((s) => s.chip));
  for (const s of switchers) {
    for (const n of powerNets(s)) if (!nets.has(n)) nets.set(n, new Set());
    for (const n of s.switchNets) {
      for (const c of project.board.components) for (const [pad, net] of Object.entries(c.padNets)) if (net === n) nets.get(n)!.add(`${c.ref}.${pad}`);
    }
    for (const h of s.hot) {
      for (const p of h.at.pads) nets.get(h.net)!.add(`${h.at.ref}.${p}`);
      for (const c of h.caps) nets.get(h.net)!.add(`${c.ref}.${c.pad}`);
    }
    if (s.smooth) {
      nets.get(s.smooth.net)!.add(`${s.inductor}.${s.smooth.pad}`);
      for (const c of s.smooth.caps) if (c.farads > BULK) nets.get(s.smooth.net)!.add(`${c.ref}.${c.pad}`);
    }
    for (const c of project.board.components) {
      if (!/^C\d/i.test(c.ref) || faradsOf(c.value) <= BULK) continue;
      for (const [pad, net] of Object.entries(c.padNets)) if (s.beyond.includes(net)) nets.get(net)!.add(`${c.ref}.${pad}`);
    }
  }
  // Other parts take or give real current unless they are resistors, small capacitors, LEDs or fine-pitch logic.
  const through = new Set<string>();
  for (const c of project.board.components) {
    if (chips.has(c.ref) || /^(R|C|D|LED|Y)\d/i.test(c.ref)) continue;
    for (const p of findFootprint(project, c.footprintId)?.pads ?? []) if (Math.min(p.w, p.h) >= FINE) through.add(`${c.ref}.${p.number}`);
  }
  return (net, label) => {
    const own = nets.get(net);
    return !!own && (own.has(label) || through.has(label));
  };
}

/** A missing connection that will carry that current. Copper laid already counts as good. */
export const carriesPower = (isPad: ReturnType<typeof powerPads>) => (r: RatLine): boolean =>
  [r.from, r.to].every((label) => label === 'via' || label.startsWith('track ') || isPad(r.net, label)) && (isPad(r.net, r.from) || isPad(r.net, r.to));

/**
 * Distances a new piece of copper has to keep, checked against everything on the board. `slack`
 * forgives that much, for copper that keeps its place beside a part drawn with rounded figures.
 */
export function roomOn(project: Project, slack = 0) {
  const { board } = project;
  const rules = board.rules;
  const edges = [board.outline, ...board.cutouts.filter((c) => c.pts.length >= 2)].map((o) => outlineToPoly(o, 0.02));
  const bare = board.components.flatMap((c) => (findFootprint(project, c.footprintId)?.pads ?? []).filter((p) => p.type === 'npth').flatMap((p) => padHole(c, p) ?? []));
  const areas = keepoutAreas(project);
  /** Is every point of a shape inside the board and far enough from its edges? */
  const inside = (prim: Prim): boolean => {
    for (let i = 0; i < prim.pts.length; i += 2) {
      const x = prim.pts[i], y = prim.pts[i + 1];
      if (!pointInPoly(x, y, edges[0]) || edges.slice(1).some((c) => pointInPoly(x, y, c))) return false;
      if (edges.some((e) => pointPolyEdgeDist(x, y, e) < prim.r + rules.edgeClearance - slack)) return false;
    }
    // A long straight piece can pass a corner of the outline that neither of its ends is near.
    return edges.every((e) => {
      for (let i = 0; i < e.length; i += 2) if (primPointGap(prim, e[i], e[i + 1]) < rules.edgeClearance - slack) return false;
      return true;
    });
  };
  return (prim: Prim, net: string, layers: readonly CopperLayer[], items: readonly CopperItem[]): boolean => {
    const b = primBBox(prim), k = rules.clearance - slack;
    for (const it of items) {
      if (it.net === net && it.net) continue;
      if (it.bbox.x1 > b.x2 + k || it.bbox.x2 < b.x1 - k || it.bbox.y1 > b.y2 + k || it.bbox.y2 < b.y1 - k) continue;
      if (layers.some((l) => it.layers.includes(l)) && primGap(prim, it.prim) < k) return false;
    }
    return bare.every((h) => primGap(prim, h) >= rules.edgeClearance - slack) && !areas.some((a) => reachesInto(prim, a.pts)) && inside(prim);
  };
}

const withCopper = (p: Project, tracks: Track[], vias: Via[]): Project => ({ ...p, board: { ...p.board, tracks: [...p.board.tracks, ...tracks], vias: [...p.board.vias, ...vias] } });
const openIn = (p: Project): number => analyzeConnectivity(p).ratsnest.length;

/** Widen the tracks named in `result.power` and give the ground pads that matter their vias. `nets` limits the work to these. */
export function finishPower(project: Project, result: AutorouteResult, nets?: string[]): AutorouteResult {
  const { power = [], ...rest } = result;
  const switchers = findSwitchers(project);
  if (!switchers.length) return rest;
  const open = openIn(withCopper(project, rest.tracks, rest.vias));
  const fits = roomOn(project);
  let tracks = rest.tracks;

  const heavy = new Set(power);
  for (const limit of heavy.size ? [1, 0.8, 0.6, POWER_WIDTH] : []) {
    const items = copperItems(withCopper(project, rest.tracks, rest.vias));
    const next = rest.tracks.map((t) => {
      if (!heavy.has(t.id)) return t;
      const width = WIDER.find((w) => w <= limit && w > t.width && fits(trackPrim({ ...t, width: w }), t.net, [t.layer], items));
      if (!width) return t;
      const wide = { ...t, width };
      const it = items.find((i) => i.id === t.id)!;
      it.prim = trackPrim(wide);
      it.bbox = primBBox(it.prim);
      return wide;
    });
    if (openIn(withCopper(project, next, rest.vias)) > open) continue;
    tracks = next;
    break;
  }

  const vias = [...rest.vias];
  for (const s of switchers) {
    if (nets && !nets.includes(s.ground)) continue;
    const added = groundVias(withCopper(project, tracks, vias), s, fits);
    if (!added.vias.length || openIn(withCopper(project, [...tracks, ...added.tracks], [...vias, ...added.vias])) > open) continue;
    tracks = [...tracks, ...added.tracks];
    vias.push(...added.vias);
  }
  return { ...rest, tracks, vias };
}

/** Vias from the ground pads of a regulator's power parts to the ground pour on another layer. */
function groundVias(p: Project, s: Switcher, fits: ReturnType<typeof roomOn>): { tracks: Track[]; vias: Via[] } {
  const { board } = p;
  const rules = board.rules;
  const out: { tracks: Track[]; vias: Via[] } = { tracks: [], vias: [] };
  const planes = board.zones.filter((z) => z.net === s.ground);
  const all = copperLayers(board.copperLayers);
  const items = copperItems(p);
  const holes = boardHoles(p).map((h) => h.prim);
  const smd = items.filter((i) => i.kind === 'pad' && i.layers.length === 1);
  const r = rules.viaDia / 2;

  const wanted: { label: string; count: number }[] = [];
  const want = (ref: string, pads: string[], count: number): void => {
    for (const n of pads) if (!wanted.some((w) => w.label === `${ref}.${n}`)) wanted.push({ label: `${ref}.${n}`, count });
  };
  for (const h of s.hot) want(h.ground.ref, h.ground.pads, 2);
  for (const h of s.hot) for (const c of h.caps) want(c.ref, [c.groundPad], c.farads > BULK ? 2 : 1);
  for (const c of s.smooth?.caps ?? []) if (c.farads > BULK) want(c.ref, [c.groundPad], 1);
  const chip = board.components.find((c) => c.ref === s.chip)!;

  const made: { via: Via; track: Track }[] = [];
  for (const { label, count } of wanted) {
    for (const pad of smd.filter((i) => i.label === label && i.net === s.ground)) {
      // Capacitors of the same net elsewhere on the board are not this regulator's business.
      if (Math.hypot(pad.x - chip.x, pad.y - chip.y) > 15) continue;
      const below = planes.filter((z) => !pad.layers.includes(z.layer) && all.includes(z.layer));
      if (!below.length) continue;
      let have = [...board.vias, ...made.map((m) => m.via)].filter((v) => v.net === s.ground && primPointGap(pad.prim, v.x, v.y) <= v.dia / 2 + VIA_REACH).length;
      const spots: { x: number; y: number; far: number }[] = [];
      for (let a = 0; a < 16; a++) {
        const dx = Math.cos((a * Math.PI) / 8), dy = Math.sin((a * Math.PI) / 8);
        for (let d = 0.2; d < 6; d += 0.05) {
          const x = Math.round((pad.x + dx * d) * 1000) / 1000, y = Math.round((pad.y + dy * d) * 1000) / 1000;
          const gap = primPointGap(pad.prim, x, y) - r;
          if (gap < VIA_GAP) continue;
          if (gap > VIA_REACH) break;
          spots.push({ x, y, far: gap });
        }
      }
      spots.sort((a, b) => a.far - b.far);
      for (const q of spots) {
        if (have >= count) break;
        const via: Via = { id: `vpw${label}-${have}`, net: s.ground, x: q.x, y: q.y, dia: rules.viaDia, drill: rules.viaDrill };
        const hole: Prim = { pts: [q.x, q.y], r: via.drill / 2 };
        if (holes.some((h) => primGap(h, hole) < rules.minHoleGap)) continue;
        if (smd.some((i) => i !== pad && primPointGap(i.prim, q.x, q.y) < r + VIA_GAP)) continue;
        if (!below.some((z) => pointInPoly(q.x, q.y, z.pts)) || !fits(viaPrim(via), s.ground, all, items)) continue;
        const ends = { x1: pad.x, y1: pad.y, x2: q.x, y2: q.y };
        const width = [0.6, 0.5, 0.4, 0.3, 0.25].find((w) => w >= rules.minTrackWidth && fits(trackPrim({ ...ends, width: w }), s.ground, pad.layers, items));
        if (!width) continue;
        holes.push(hole);
        made.push({ via, track: { id: `tpw${label}-${have}`, net: s.ground, layer: pad.layers[0], width, ...ends } });
        have++;
      }
    }
  }
  if (!made.length) return out;
  // Keep those that really arrive in a pour: part of it may be cut off there, or taken by another net's.
  const fills = zoneFills(withCopper(p, made.map((m) => m.track), made.map((m) => m.via)));
  const stamp = Date.now().toString(36);
  made.forEach((m, i) => {
    const pad = smd.find((k) => k.label === m.track.id.slice(3, m.track.id.lastIndexOf('-')));
    // Where another net's pour has the place, the via gets an island no larger than itself.
    const plane = (z: Zone): boolean => {
      const fill = fills.get(z.id) ?? [], k = pointInFill(fill, m.via.x, m.via.y);
      return k >= 0 && Math.abs(polyArea(fill[k][0])) > PLANE;
    };
    if (!planes.some((z) => !pad?.layers.includes(z.layer) && plane(z))) return;
    out.vias.push({ ...m.via, id: `vpw${stamp}${s.chip}${i}` });
    out.tracks.push({ ...m.track, id: `tpw${stamp}${s.chip}${i}` });
  });
  return out;
}
