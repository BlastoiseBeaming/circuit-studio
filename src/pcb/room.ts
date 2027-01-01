// Room for copper that is not there yet: where a via of a net fits near a place, on every layer
// at once, and whether a track can get away from a pad at all.
//
// Both are what somebody who finishes a board by hand has to find out, and what a look at one
// layer does not show: a via needs room on all of them, and a pin that the router left open is
// most often not far from its goal but shut in where it stands. The tests are the ones the rule
// check makes of finished copper (clearance to other nets, the room a drill needs, the edge of
// the board, copper-free areas), asked of a point before anything is put there.
import type { CopperLayer, Project } from '../core/types';
import { analyzeConnectivity, boardPolygons, type CopperItem, type RatLine } from '../core/board';
import { boardHoles } from '../core/drc';
import { pointInPoly, pointPolyEdgeDist } from '../core/geom';
import { keepoutAreas } from '../core/keepout';
import { copperLayers, nearestOn, primPointGap } from '../core/shapes';
import { planeLayers } from '../core/zones';

/** Half a micron of grace, as the rule check gives. */
const TOL = 5e-4;

/** Something that stands in the way of new copper: what it is in words, and where it is nearest. */
export interface Obstacle {
  what: string;
  layer: CopperLayer | 'all layers';
  /** The track, via or part that it is, where it is one. */
  id?: string;
  x: number;
  y: number;
}

const named = (it: CopperItem): string => `${it.kind === 'pad' ? `pad ${it.label}` : it.kind === 'via' ? 'a via' : 'a track'}${it.net ? ` of ${it.net}` : ''}`;
const layerOf = (it: CopperItem): CopperLayer | 'all layers' => (it.layers.length > 1 ? 'all layers' : it.layers[0]);

/** How much room a via would have at a point: nothing or more when it fits, and what is nearest to being in its way. */
export interface ViaFit {
  /** mm to spare; less than nothing when the via does not fit there. */
  slack: number;
  by: Obstacle | null;
}

/**
 * The room a via of a net has, point by point, within a box: made once for a region and asked as often as
 * need be. A via is copper on every layer and a hole: it keeps the clearance from copper of other nets on all
 * of them, the room a drill needs from every other hole, the edge clearance from the edge of the board and
 * from unplated holes, and stays out of copper-free areas.
 */
export function viaRoomIn(project: Project, items: CopperItem[], net: string, box: { x1: number; y1: number; x2: number; y2: number }, size: { dia: number; drill: number }, moving?: string): (x: number, y: number) => ViaFit {
  const { board } = project, { rules } = board;
  const r = size.dia / 2, hole = size.drill / 2;
  const far = r + Math.max(rules.clearance, rules.edgeClearance, rules.minHoleGap) + 1;
  const inBox = (b: { x1: number; y1: number; x2: number; y2: number }): boolean => b.x1 <= box.x2 + far && b.x2 >= box.x1 - far && b.y1 <= box.y2 + far && b.y2 >= box.y1 - far;
  const foreign = items.filter((it) => it.net !== net && inBox(it.bbox));
  // `moving`: a via that is to be moved to the place asked about. Its own hole is not in its way.
  const holes = boardHoles(project).filter((h) => h.id !== moving && inBox(h.bbox));
  const { outline, cutouts } = boardPolygons(board);
  const bare = keepoutAreas(project);
  return (x, y) => {
    let slack = Infinity, by: Obstacle | null = null;
    const take = (s: number, o: () => Obstacle): void => {
      if (s < slack) [slack, by] = [s, o()];
    };
    for (const it of foreign) {
      // What is further off than this leaves a millimetre to spare and more: how much more is not asked.
      if (it.bbox.x1 > x + far || it.bbox.x2 < x - far || it.bbox.y1 > y + far || it.bbox.y2 < y - far) continue;
      take(primPointGap(it.prim, x, y) - r - (rules.clearance - TOL), () => {
        const [ox, oy] = nearestOn(it.prim, x, y);
        return { what: named(it), layer: layerOf(it), id: it.id, x: ox, y: oy };
      });
    }
    for (const h of holes) {
      if (h.bbox.x1 > x + far || h.bbox.x2 < x - far || h.bbox.y1 > y + far || h.bbox.y2 < y - far) continue;
      const gap = primPointGap(h.prim, x, y);
      take(gap - hole - (rules.minHoleGap - TOL), () => ({ what: h.label, layer: 'all layers', id: h.id, x: h.prim.pts[0], y: h.prim.pts[1] }));
      // An unplated hole is drilled last, like the edge, and copper keeps off it as it does off the edge.
      if (!h.plated) take(gap - r - (rules.edgeClearance - TOL), () => ({ what: h.label, layer: 'all layers', id: h.id, x: h.prim.pts[0], y: h.prim.pts[1] }));
    }
    if (outline.length >= 6) {
      const edge = (): Obstacle => ({ what: 'the edge of the board', layer: 'all layers', x, y });
      if (!pointInPoly(x, y, outline) || cutouts.some((c) => pointInPoly(x, y, c))) take(-r, edge);
      else take(Math.min(pointPolyEdgeDist(x, y, outline), ...cutouts.map((c) => pointPolyEdgeDist(x, y, c))) - r - (rules.edgeClearance - TOL), edge);
    }
    for (const a of bare) {
      const where = (): Obstacle => ({ what: a.ref ? `the copper-free area of ${a.ref}` : 'a copper-free area', layer: 'all layers', id: a.id, x, y });
      if (pointInPoly(x, y, a.pts)) take(-r, where);
      else take(pointPolyEdgeDist(x, y, a.pts) - r - TOL, where);
    }
    return { slack, by };
  };
}

export interface ViaSite {
  x: number;
  y: number;
  /** How far from the point that was asked about, mm. */
  far: number;
  /** How much room it has to spare, mm. */
  spare: number;
  /** The solder pad its hole would be in, where it is in one: the rule check warns of a via there. */
  inPad?: string;
}

/** A via that nearly fits: where, and what it is short of. */
export interface NearMiss {
  x: number;
  y: number;
  far: number;
  /** How much room is missing, mm. */
  short: number;
  by: Obstacle;
}

/** Two places for a via are not the same place when they are this far apart, mm. */
const APART = 0.25;
/** Places in a solder pad that are listed, at most: the rule check warns of a via there. */
const IN_PADS = 2;

/**
 * Where a via of a net fits within `reach` of a point, the nearest first (those whose hole would be in a solder
 * pad of the net after the others: they are the last resort), where it comes nearest to fitting when it
 * fits nowhere, and what room it has at the point itself. `moving` is the id of a via that is to be moved
 * there: it is not in its own way. Looked for every 0.05 mm (every 0.1 mm beyond 2 mm of reach), and a place that
 * is short of room by less than a step is moved off what is in its way and asked again: on a crowded board the
 * places there are have hundredths of a millimetre to spare.
 */
export function viaSites(project: Project, items: CopperItem[], net: string, cx: number, cy: number, reach: number, size: { dia: number; drill: number }, most = 12, moving?: string): { sites: ViaSite[]; nearest: NearMiss | null; there: ViaFit } {
  const step = reach <= 2 ? 0.05 : 0.1, n = Math.ceil(reach / step);
  const fit = viaRoomIn(project, items, net, { x1: cx - reach, y1: cy - reach, x2: cx + reach, y2: cy + reach }, size, moving);
  const um = (v: number): number => Math.round(v * 1000) / 1000;
  const found: { x: number; y: number; far: number; slack: number }[] = [];
  let nearest: NearMiss | null = null;
  const tried = (x: number, y: number, again: number): void => {
    const far = Math.hypot(x - cx, y - cy);
    if (far > reach + 1e-9) return;
    const got = fit(x, y);
    if (got.slack >= 0) {
      found.push({ x, y, far, slack: got.slack });
      return;
    }
    if (got.by && (!nearest || -got.slack < nearest.short)) nearest = { x, y, far, short: -got.slack, by: got.by };
    // Nearly: a little further from what is in the way, it may fit.
    if (again > 0 && got.by && got.slack > -step) {
      const dx = x - got.by.x, dy = y - got.by.y, d = Math.hypot(dx, dy);
      if (d > 1e-9) tried(um(x + (dx / d) * (-got.slack + 0.002)), um(y + (dy / d) * (-got.slack + 0.002)), again - 1);
    }
  };
  for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) tried(um(cx + i * step), um(cy + j * step), 2);
  found.sort((a, b) => a.far - b.far || b.slack - a.slack);
  // A hole in a solder pad of the net itself: allowed, and warned of.
  const smd = items.filter((it) => it.kind === 'pad' && it.net === net && it.layers.length === 1 && Math.min(it.bbox.x2 - it.bbox.x1, it.bbox.y2 - it.bbox.y1) < 1.8);
  const padAt = (q: { x: number; y: number }): string | undefined => smd.find((it) => primPointGap(it.prim, q.x, q.y) - size.drill / 2 < -0.05)?.label;
  // Clear of solder pads first, the nearest first; then the nearest one or two in a pad, which are the last resort.
  const sites: ViaSite[] = [], inPads: ViaSite[] = [];
  for (const q of found) {
    const pad = padAt(q), into = pad ? inPads : sites;
    if (into.length >= (pad ? IN_PADS : most) || into.some((s) => Math.hypot(s.x - q.x, s.y - q.y) < APART)) continue;
    into.push({ x: q.x, y: q.y, far: q.far, spare: q.slack, ...(pad ? { inPad: pad } : {}) });
  }
  sites.push(...inPads);
  // `there`: the very point asked about, whatever fits round it.
  return { sites, nearest: sites.length ? null : nearest, there: fit(cx, cy) };
}

/** What was found out about the way from a piece of copper into the board. */
export interface WayOut {
  /** Nothing gets away from it: every way a track could take ends within `reach`. */
  boxed: boolean;
  /** How far from it a track gets at most, mm. */
  reach: number;
  /** The layers a track from it gets onto. */
  layers: CopperLayer[];
  /** Whether a via fits anywhere a track from it gets to. */
  via: boolean;
  /** What a track runs up against, the most often met first. */
  walls: Obstacle[];
  /** What keeps a via out at the places a track gets to where none fits: said where none fits anywhere. */
  noVia: Obstacle[];
  /** The width of the track that was tried, mm. */
  width: number;
  /** What the end is: a pad, or a track or via that hangs on one. */
  of: CopperItem['kind'];
}

/** How far round an end the board is looked at, mm, and in what steps. */
const AROUND = 2.5, STEP = 0.05;

/**
 * Whether a track can get away from one end of an open connection: from the pad, or the piece of copper, at a
 * point, through whatever hangs on it already. Spread out from it over every place where a track of the
 * board's ordinary width keeps its clearance, on every layer, changing layer wherever a via fits. Getting
 * `AROUND` mm away, or onto other copper of the net, is a way out. Otherwise it is boxed in, and the answer
 * says by what. A layer that is the plane of another net takes no track unless `usePlanes`. (A pour is not
 * asked about: where its copper is, a track of its net has room too, and goes on through it.)
 */
export function wayOut(project: Project, items: CopperItem[], end: { net: string; x: number; y: number }, opts: { usePlanes?: boolean; cluster?: Map<string, number> } = {}): WayOut | null {
  const { board } = project, { rules } = board;
  const layers = copperLayers(board.copperLayers), L = layers.length;
  const width = rules.trackWidth, half = width / 2;
  const start = items.find((it) => it.net === end.net && Math.hypot(it.x - end.x, it.y - end.y) < 1e-6);
  if (!start) return null;
  const cluster = opts.cluster ?? analyzeConnectivity(project, items).cluster, mine = cluster.get(start.key);
  const N = 2 * Math.round(AROUND / STEP) + 1, mid = (N - 1) / 2;
  const X = (i: number): number => end.x + (i - mid) * STEP, Y = (j: number): number => end.y + (j - mid) * STEP;
  const box = { x1: X(0), y1: Y(0), x2: X(N - 1), y2: Y(N - 1) };
  const grown = rules.clearance + width + 0.1;
  const inBox = (it: CopperItem): boolean => it.bbox.x1 <= box.x2 + grown && it.bbox.x2 >= box.x1 - grown && it.bbox.y1 <= box.y2 + grown && it.bbox.y2 >= box.y1 - grown;
  const near = items.filter(inBox);
  const foreign = layers.map((l) => near.filter((it) => it.net !== end.net && it.layers.includes(l)));
  const own = layers.map((l) => near.filter((it) => it.net === end.net && it.layers.includes(l)));
  const planes = planeLayers(board);
  const shut = layers.map((l) => !opts.usePlanes && planes.has(l) && planes.get(l) !== end.net);
  const { outline, cutouts } = boardPolygons(board);
  const bare = keepoutAreas(project);
  const viaFit = viaRoomIn(project, items, end.net, box, { dia: rules.viaDia, drill: rules.viaDrill });

  // What each place is: 1 free for a track, 2 copper of this end already, 3 other copper of the net (a way out), 0 closed.
  const FREE = 1, OWN = 2, OTHER = 3, CLOSED = 0;
  const known = new Int8Array(L * N * N).fill(-1);
  const wall = new Map<number, Obstacle>();
  const what = (l: number, i: number, j: number): number => {
    const at = (l * N + j) * N + i;
    if (known[at] >= 0) return known[at];
    const x = X(i), y = Y(j);
    const closed = (o: Obstacle): number => {
      wall.set(at, o);
      return (known[at] = CLOSED);
    };
    for (const it of own[l]) {
      if (it.bbox.x1 > x || it.bbox.x2 < x || it.bbox.y1 > y || it.bbox.y2 < y || primPointGap(it.prim, x, y) > 0) continue;
      return (known[at] = cluster.get(it.key) === mine ? OWN : OTHER);
    }
    if (outline.length >= 6) {
      const off = !pointInPoly(x, y, outline) || cutouts.some((c) => pointInPoly(x, y, c));
      if (off || Math.min(pointPolyEdgeDist(x, y, outline), ...cutouts.map((c) => pointPolyEdgeDist(x, y, c))) < rules.edgeClearance + half - TOL) return closed({ what: 'the edge of the board', layer: 'all layers', x, y });
    }
    for (const a of bare) if (pointInPoly(x, y, a.pts) || pointPolyEdgeDist(x, y, a.pts) < half) return closed({ what: a.ref ? `the copper-free area of ${a.ref}` : 'a copper-free area', layer: 'all layers', id: a.id, x, y });
    if (shut[l]) return closed({ what: `the ${planes.get(layers[l])} plane, which takes no tracks`, layer: layers[l], x, y });
    let worst: CopperItem | null = null, least = rules.clearance + half - TOL;
    for (const it of foreign[l]) {
      if (it.bbox.x1 > x + least || it.bbox.x2 < x - least || it.bbox.y1 > y + least || it.bbox.y2 < y - least) continue;
      const gap = primPointGap(it.prim, x, y);
      if (gap < least) [worst, least] = [it, gap];
    }
    if (worst) {
      const [ox, oy] = nearestOn(worst.prim, x, y);
      return closed({ what: named(worst), layer: layers[l], id: worst.id, x: ox, y: oy });
    }
    return (known[at] = FREE);
  };
  const fits = new Int8Array(N * N).fill(-1), noVia = new Map<number, Obstacle>();
  const viaAt = (i: number, j: number): boolean => {
    const c = j * N + i;
    if (fits[c] < 0) {
      const got = viaFit(X(i), Y(j));
      fits[c] = got.slack >= 0 ? 1 : 0;
      if (got.slack < 0 && got.by) noVia.set(c, got.by);
    }
    return fits[c] === 1;
  };

  const seen = new Uint8Array(L * N * N), todo: number[] = [];
  const put = (l: number, i: number, j: number): void => {
    const at = (l * N + j) * N + i;
    if (!seen[at]) (seen[at] = 1, todo.push(at));
  };
  start.layers.forEach((name) => put(layers.indexOf(name), mid, mid));
  let reach = 0, via = false;
  const onLayer = new Set<number>(), met = new Map<string, { o: Obstacle; n: number }>(), unfit = new Map<string, { o: Obstacle; n: number }>();
  const tally = (into: Map<string, { o: Obstacle; n: number }>, o: Obstacle): void => {
    const key = `${o.id ?? o.what}|${o.layer}`, had = into.get(key);
    if (had) had.n++;
    else into.set(key, { o, n: 1 });
  };
  const free = (): WayOut => ({ boxed: false, reach: AROUND, layers: [...onLayer].sort((a, b) => a - b).map((l) => layers[l]), via, walls: [], noVia: [], width, of: start.kind });
  while (todo.length) {
    const at = todo.pop()!, i = at % N, j = ((at / N) | 0) % N, l = (at / (N * N)) | 0;
    const kind = what(l, i, j);
    // The place it starts at is its own, whatever stands close by.
    const here = at === (l * N + mid) * N + mid && start.layers.includes(layers[l]) ? OWN : kind;
    if (here === CLOSED) {
      // Come down by a via onto a layer where no track goes on from it.
      const o = wall.get(at);
      if (o) tally(met, o);
      continue;
    }
    if (here === OTHER) return free();
    if (i === 0 || j === 0 || i === N - 1 || j === N - 1) return free();
    onLayer.add(l);
    reach = Math.max(reach, Math.hypot(X(i) - end.x, Y(j) - end.y));
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        if (!di && !dj) continue;
        const next = what(l, i + di, j + dj);
        if (next === CLOSED) {
          const o = wall.get((l * N + j + dj) * N + i + di);
          if (o) tally(met, o);
          continue;
        }
        put(l, i + di, j + dj);
      }
    }
    // Onto the other layers wherever a via fits, and through a hole of the net's own that is there.
    const through = own[l].some((it) => it.layers.length > 1 && cluster.get(it.key) === mine && primPointGap(it.prim, X(i), Y(j)) <= 0);
    if (through || viaAt(i, j)) {
      via ||= !through;
      for (let nl = 0; nl < L; nl++) if (nl !== l) put(nl, i, j);
    } else {
      const o = noVia.get(j * N + i);
      if (o) tally(unfit, o);
    }
  }
  const most = (m: Map<string, { o: Obstacle; n: number }>, k: number): Obstacle[] => [...m.values()].sort((a, b) => b.n - a.n).slice(0, k).map((q) => q.o);
  // A plane that takes no tracks is said whatever else there is: it is the one wall that a word to the router opens.
  const walls = most(met, 4), plane = [...met.values()].map((q) => q.o).find((o) => /plane, which takes no tracks$/.test(o.what));
  if (plane && !walls.includes(plane)) walls[walls.length - 1] = plane;
  return { boxed: true, reach, layers: [...onLayer].sort((a, b) => a - b).map((l) => layers[l]), via, walls, noVia: most(unfit, 3), width, of: start.kind };
}

const listed = (names: string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
const placed = (o: Obstacle): string => `${o.what}${o.layer === 'all layers' ? '' : ` on ${o.layer}`}${o.id && /^a (track|via)/.test(o.what) ? ` (${o.id})` : ''}`;

/** In words: that an end is boxed in, how far a track gets from it, and what shuts it in. */
export function boxedIn(label: string, out: WayOut): string {
  const mm = (v: number): string => (Math.ceil(v * 20 - 1e-9) / 20).toFixed(2);
  const where = out.layers.length ? `on ${listed(out.layers)}` : '';
  const walls = out.walls.length ? ` In its way: ${listed(out.walls.map(placed))}.` : '';
  const vias = out.via
    ? ' A via fits there, and no track gets away from it on any layer.'
    : ` No via fits anywhere it gets to${out.noVia.length ? `: ${listed(out.noVia.map(placed))} ${out.noVia.length > 1 ? 'are' : 'is'} too near for one` : ''}.`;
  return `${label} is boxed in: a ${out.width} mm track gets no further than ${mm(out.reach)} mm from it ${where}.${vias}${walls} Move or narrow what is named (remove_copper, move_copper, change_copper), then route it again.`.replace(/ +\./g, '.');
}

/**
 * Why a connection stays open, for each of its ends that is boxed in: nothing where both have a way out (then
 * the trouble lies between them, and a look at the board is what shows it).
 */
export function whyOpen(project: Project, items: CopperItem[], r: RatLine, opts: { usePlanes?: boolean; cluster?: Map<string, number> } = {}): string[] {
  const out: string[] = [];
  for (const [label, x, y] of [[r.from, r.x1, r.y1], [r.to, r.x2, r.y2]] as const) {
    const way = wayOut(project, items, { net: r.net, x, y }, opts);
    if (way?.boxed) out.push(boxedIn(way.of === 'pad' ? label : `The ${label} of ${r.net} at (${Math.round(x * 1000) / 1000}, ${Math.round(y * 1000) / 1000})`, way));
  }
  return out;
}
