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
import { viaSites } from './room';

/** Width the router gives the tracks that carry a regulator's current, mm. */
export const POWER_WIDTH = 0.5;
/** Widths tried afterwards, widest first. 1 mm of outer copper carries about 2.4 A at a 10 degree rise. */
const WIDER = [1, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3];
/** A ground via counts as a pad's own when it is no further from it than this. */
const VIA_REACH = 1.2;
/** Gap between a solder pad and the via beside it, so that solder stays on the pad. */
export const VIA_GAP = 0.1;
/** Below this a pad belongs to a fine-pitch chip, which takes little current per pin. */
const FINE = 0.45;
const BULK = 0.9e-6;
/** Smallest piece of pour that is worth a ground via, mm2. */
const PLANE = 20;
/** A pad this large both ways is there for heat and current, not for a lead: its vias go into it. The rule check minds a via on smaller ones. */
export const HEAT_PAD = 1.8;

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
      // Everything on the switch node but the capacitor the chip makes its gate supply with: that one carries
      // pulses of charge and none of the coil's current, and a thin track to it is all it needs.
      for (const c of project.board.components) for (const [pad, net] of Object.entries(c.padNets)) if (net === n && !s.boot.includes(c.ref)) nets.get(n)!.add(`${c.ref}.${pad}`);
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
    const { made } = groundVias(withCopper(project, tracks, vias), regulatorGrounds(project, s), fits);
    const added = { tracks: made.flatMap((m) => m.tracks), vias: made.flatMap((m) => m.vias) };
    if (!added.vias.length || openIn(withCopper(project, [...tracks, ...added.tracks], [...vias, ...added.vias])) > open) continue;
    tracks = [...tracks, ...added.tracks];
    vias.push(...added.vias);
  }
  return { ...rest, tracks, vias };
}

/** A pad that is to have vias of its own into the pour of its net on another layer. */
export interface GroundWant {
  label: string;
  net: string;
  count: number;
  /** Only where the pad lies no further than `reach` from here: the same part elsewhere on the board is somebody else's. */
  near?: { x: number; y: number; reach: number };
}

/** The ground pads of a regulator's power parts, with the vias each is to have. */
export function regulatorGrounds(p: Project, s: Switcher): GroundWant[] {
  const out: GroundWant[] = [];
  const chip = p.board.components.find((c) => c.ref === s.chip);
  // Capacitors of the same net elsewhere on the board are not this regulator's business.
  const near = chip ? { x: chip.x, y: chip.y, reach: 15 } : undefined;
  const want = (ref: string, pads: string[], count: number): void => {
    for (const n of pads) if (!out.some((w) => w.label === `${ref}.${n}`)) out.push({ label: `${ref}.${n}`, net: s.ground, count, near });
  };
  for (const h of s.hot) want(h.ground.ref, h.ground.pads, 2);
  for (const h of s.hot) for (const c of h.caps) want(c.ref, [c.groundPad], c.farads > BULK ? 2 : 1);
  for (const c of s.smooth?.caps ?? []) if (c.farads > BULK) want(c.ref, [c.groundPad], 1);
  return out;
}

/** The solder pads that are to have vias, where their net has a pour on another layer, with what each has already. */
function wanting(p: Project, wants: readonly GroundWant[], items: readonly CopperItem[], more: readonly Via[] = []): { want: GroundWant; pad: CopperItem; below: Zone[]; have: number }[] {
  const { board } = p, all = copperLayers(board.copperLayers), out: ReturnType<typeof wanting> = [];
  for (const want of wants) {
    const planes = board.zones.filter((z) => !z.keepout && z.net === want.net);
    for (const pad of items) {
      if (pad.kind !== 'pad' || pad.layers.length !== 1 || pad.label !== want.label || pad.net !== want.net) continue;
      if (want.near && Math.hypot(pad.x - want.near.x, pad.y - want.near.y) > want.near.reach) continue;
      const below = planes.filter((z) => !pad.layers.includes(z.layer) && all.includes(z.layer));
      if (!below.length) continue;
      out.push({ want, pad, below, have: [...board.vias, ...more].filter((v) => v.net === want.net && primPointGap(pad.prim, v.x, v.y) <= v.dia / 2 + VIA_REACH).length });
    }
  }
  return out;
}

/** The pads among these that are short of their vias as the board stands, each with how many it has and how many it was to have. */
export function groundLack(p: Project, wants: readonly GroundWant[]): { label: string; have: number; count: number }[] {
  const out = new Map<string, { label: string; have: number; count: number }>();
  for (const q of wanting(p, wants, copperItems(p))) if (q.have < q.want.count && !out.has(q.want.label)) out.set(q.want.label, { label: q.want.label, have: q.have, count: q.want.count });
  return [...out.values()];
}
export const groundShort = (p: Project, wants: readonly GroundWant[]): string[] => groundLack(p, wants).map((q) => q.label);

/** A pad large enough both ways to be there for heat and current: its vias go into it. */
export const heatPad = (pad: CopperItem): boolean => Math.min(pad.bbox.x2 - pad.bbox.x1, pad.bbox.y2 - pad.bbox.y1) >= HEAT_PAD;

/**
 * Where the vias of one solder pad can go, the nearest first: into it where it is large enough to be
 * there for heat, from its middle outwards; else beside it, clear of it by what keeps the solder on the
 * pad and no further off than still counts as its own. Whether there is room at a place is for the
 * caller to say.
 */
export function viaSpots(pad: CopperItem, rules: Project['board']['rules'], dia = rules.viaDia, drill = rules.viaDrill): { x: number; y: number; far: number }[] {
  const spots: { x: number; y: number; far: number }[] = [], r = dia / 2;
  if (heatPad(pad)) {
    // In the pad, from its middle outwards, with a little more than the least between them.
    const pitch = Math.max(dia, drill + rules.minHoleGap) + 0.2;
    for (let i = -4; i <= 4; i++) {
      for (let j = -4; j <= 4; j++) {
        const x = Math.round((pad.x + i * pitch) * 1000) / 1000, y = Math.round((pad.y + j * pitch) * 1000) / 1000;
        // Wholly on the pad: its rim all round.
        if (Array.from({ length: 8 }, (_, a) => (a * Math.PI) / 4).every((a) => primPointGap(pad.prim, x + r * Math.cos(a), y + r * Math.sin(a)) <= 0)) spots.push({ x, y, far: Math.hypot(i, j) });
      }
    }
  } else {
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
  }
  return spots.sort((a, b) => a.far - b.far);
}

/**
 * Vias from solder pads to the pour of their net on another layer, each beside its pad with a short
 * track to it: the nearest place that keeps every rule and leaves the solder on the pad. The large
 * pad under a chip gets its vias inside it, which is where they belong. A pad that has its vias
 * already gets none. What was made is said pad by pad; `groundShort` says which pads are still
 * short of theirs afterwards: there was no room.
 */
export function groundVias(p: Project, wants: readonly GroundWant[], fits: ReturnType<typeof roomOn>): { made: { label: string; tracks: Track[]; vias: Via[] }[] } {
  const { board } = p;
  const rules = board.rules;
  const all = copperLayers(board.copperLayers);
  const items = copperItems(p);
  const holes = boardHoles(p).map((h) => h.prim);
  const smd = items.filter((i) => i.kind === 'pad' && i.layers.length === 1);
  const r = rules.viaDia / 2;

  const made: { label: string; net: string; pad: CopperItem; via: Via; track: Track | null }[] = [];
  for (const want of wants) {
    const { label, net, count } = want;
    for (const { pad, below } of wanting(p, [want], items)) {
      let have = wanting(p, [want], [pad], made.map((m) => m.via))[0].have;
      const inside = heatPad(pad);
      /** A via there, with its short track to the pad where it is not in it: if both have room. */
      const put = (x: number, y: number): void => {
        const via: Via = { id: `vpw${label}-${have}`, net, x, y, dia: rules.viaDia, drill: rules.viaDrill };
        const hole: Prim = { pts: [x, y], r: via.drill / 2 };
        if (holes.some((h) => primGap(h, hole) < rules.minHoleGap)) return;
        if (!below.some((z) => pointInPoly(x, y, z.pts)) || !fits(viaPrim(via), net, all, items)) return;
        const ends = { x1: pad.x, y1: pad.y, x2: x, y2: y };
        const width = inside ? 0 : [0.6, 0.5, 0.4, 0.3, 0.25].find((w) => w >= rules.minTrackWidth && fits(trackPrim({ ...ends, width: w }), net, pad.layers, items));
        if (width === undefined) return;
        holes.push(hole);
        made.push({ label, net, pad, via, track: inside ? null : { id: `tpw${label}-${have}`, net, layer: pad.layers[0], width, ...ends } });
        have++;
      };
      for (const q of viaSpots(pad, rules)) {
        if (have >= count) break;
        // Off the solder of every other pad.
        if (!smd.some((i) => i !== pad && primPointGap(i.prim, q.x, q.y) < r + VIA_GAP)) put(q.x, q.y);
      }
      // Where the places right beside the pad are taken: wherever else near it a via fits on every layer with its
      // hole clear of the solder, a straight track from the pad reaches it, and it is near enough to count as the
      // pad's own. Between the pads of one net in a row there is such room (the via lies on both, its hole between
      // them), where beside any one of them there is none.
      if (have < count && !inside) {
        const reach = Math.hypot(pad.bbox.x2 - pad.bbox.x1, pad.bbox.y2 - pad.bbox.y1) / 2 + VIA_REACH;
        for (const q of viaSites(p, items, net, pad.x, pad.y, reach, { dia: rules.viaDia, drill: rules.viaDrill }, 40).sites) {
          if (have >= count) break;
          if (!q.inPad && primPointGap(pad.prim, q.x, q.y) <= r + VIA_REACH) put(q.x, q.y);
        }
      }
    }
  }
  if (!made.length) return { made: [] };
  // Keep those that really arrive in a pour: part of it may be cut off there, or taken by another net's.
  const fills = zoneFills(withCopper(p, made.flatMap((m) => m.track ?? []), made.map((m) => m.via)));
  const stamp = Date.now().toString(36);
  const out = new Map<string, { label: string; tracks: Track[]; vias: Via[] }>();
  made.forEach((m, i) => {
    // Where another net's pour has the place, the via gets an island no larger than itself.
    const plane = (z: Zone): boolean => {
      const fill = fills.get(z.id) ?? [], k = pointInFill(fill, m.via.x, m.via.y);
      return k >= 0 && Math.abs(polyArea(fill[k][0])) > PLANE;
    };
    if (!board.zones.some((z) => !z.keepout && z.net === m.net && !m.pad.layers.includes(z.layer) && plane(z))) return;
    const got = out.get(m.label) ?? out.set(m.label, { label: m.label, tracks: [], vias: [] }).get(m.label)!;
    got.vias.push({ ...m.via, id: `vpw${stamp}${i}` });
    if (m.track) got.tracks.push({ ...m.track, id: `tpw${stamp}${i}` });
  });
  return { made: [...out.values()] };
}
