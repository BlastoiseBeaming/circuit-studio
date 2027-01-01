// Copper pours. A zone is an outline the user draws on one copper layer for
// one net; the fill is what is left of it after keeping clear of the board
// edge, of every pad, track, via and hole that is not on that net, and of
// smaller pours on other nets that overlap it on the same layer. Pads on its
// own net are joined solidly or by thermal relief spokes (Zone.relief).
//
// Fills are never stored in the project. They are derived from the board, so
// they cannot go stale when a part or track moves: everything that needs them
// (the editor, connectivity, the rule check, the Gerber export, the 3D view)
// asks for them here.
//
// A fill is worked out in squares of the board (TILE), each with a rim of its
// surroundings, and the squares are joined at the end. Two reasons. Taking the
// slivers out of a fill (shrink it, grow it back) costs far more than twice as
// much on a shape twice as large: on a board of 3000 tracks the whole fill at
// once took 1.4 s, the same fill in squares 0.2 s. And a square is remembered
// with what it was made from (as text, not as objects, so that a copy of the
// board finds it too): a track put down changes the few squares it lies in and
// leaves the others as they were. What a square holds depends only on what is
// within the rim, so the result is the fill of the whole to within the
// rounding of the arcs (`fillWhole` in the tests holds the two against each
// other).
import ClipperLib, { type ExPolygon, type Path, type Paths } from 'clipper-lib';
import type { Board, CopperLayer, FootprintDef, Project, Zone } from './types';
import { fpRot, outlineToPoly, pointInPoly, polyArea } from './geom';
import { type Prim, padHole, padLayers, padPrim, primBBox, primOutline, primPointGap, trackPrim, viaPrim } from './shapes';
import { keepoutAreas } from './keepout';
import { findFootprint } from '../library';

/** Fill of one zone: polygons, each [outer, hole, hole...] as flat x,y arrays. */
export type ZoneFill = number[][][];

/** Integer units per millimetre inside Clipper (0.1 micron). */
const S = 10000;
const ARC_TOL = 0.005 * S;
/** Side of the squares a fill is worked out in, mm. */
const TILE = 8;
/** How far the squares reach into each other where they are joined, in Clipper units: enough to join them for certain. */
const SEAM = 2;

const toPath = (pts: number[]): Path => {
  const out: Path = [];
  for (let i = 0; i < pts.length; i += 2) out.push({ X: Math.round(pts[i] * S), Y: Math.round(pts[i + 1] * S) });
  return out;
};
const fromPath = (p: Path): number[] => {
  const out: number[] = [];
  for (const pt of p) out.push(pt.X / S, pt.Y / S);
  return out;
};
const rect = (x1: number, y1: number, x2: number, y2: number): Path => [{ X: x1, Y: y1 }, { X: x2, Y: y1 }, { X: x2, Y: y2 }, { X: x1, Y: y2 }];

function offset(paths: Paths, delta: number): Paths {
  if (!paths.length) return [];
  const co = new ClipperLib.ClipperOffset(2, ARC_TOL);
  co.AddPaths(paths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
  const out: Paths = [];
  co.Execute(out, delta * S);
  return out;
}

function clip(type: number, subject: Paths, clips: Paths): Paths {
  const c = new ClipperLib.Clipper();
  c.AddPaths(subject, ClipperLib.PolyType.ptSubject, true);
  if (clips.length) c.AddPaths(clips, ClipperLib.PolyType.ptClip, true);
  const out: Paths = [];
  c.Execute(type, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  return out;
}

/** Sort loose paths into outer boundaries with their holes, joining what overlaps. */
function toExPolygons(paths: Paths): ExPolygon[] {
  if (!paths.length) return [];
  const c = new ClipperLib.Clipper();
  c.AddPaths(paths, ClipperLib.PolyType.ptSubject, true);
  const tree = new ClipperLib.PolyTree();
  c.Execute(ClipperLib.ClipType.ctUnion, tree, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  return ClipperLib.JS.PolyTreeToExPolygons(tree);
}

/** Signed area of a flat x,y ring (shoelace). */
function ringArea(pts: number[]): number {
  let a = 0;
  for (let i = 0, n = pts.length; i < n; i += 2) a += pts[i] * pts[(i + 3) % n] - pts[(i + 2) % n] * pts[i + 1];
  return a / 2;
}

export type Box = [number, number, number, number];

interface Obstacle {
  net: string;
  prim: Prim;
  /** Point that must lie in copper for the item to count as joined to a fill. */
  x: number;
  y: number;
  /** Pads only: how the pad is turned, for its relief spokes, and whether it has a plated hole. */
  pad?: { rot: number; thru: boolean; narrow: number };
  /** Extent of its copper. */
  box: Box;
  /** All of the above as a text: where the texts are the same, so is the fill. */
  key: string;
}

function obstacle(net: string, prim: Prim, x: number, y: number, pad?: Obstacle['pad']): Obstacle {
  const b = primBBox(prim);
  return { net, prim, x, y, pad, box: [b.x1, b.y1, b.x2, b.y2], key: `${net}|${prim.r}|${prim.pts.join(',')}${pad ? `|${pad.rot},${pad.thru ? 1 : 0},${pad.narrow}` : ''}` };
}

/** Narrowest copper a fill is allowed to leave (thin slivers peel off in etching). */
export const zoneMinWidth = (board: Board): number => Math.max(board.rules.minTrackWidth, 0.15);

/**
 * The planes of a board: its inner layers that one pour covers (nearly) all of, each with the net
 * of that pour. A plane carries ground or a supply to every part and gives the signals on the
 * layers beside it their way back, and it does both only while no track cuts it up.
 */
export function planeLayers(board: Board): Map<CopperLayer, string> {
  const out = new Map<CopperLayer, string>();
  const whole = Math.abs(polyArea(outlineToPoly(board.outline, 0.02)));
  for (const z of board.zones) {
    if (z.keepout || z.layer === 'F.Cu' || z.layer === 'B.Cu' || out.has(z.layer)) continue;
    if (Math.abs(polyArea(z.pts)) >= 0.6 * whole) out.set(z.layer, z.net);
  }
  return out;
}

const reliefGap = (clearance: number): number => Math.max(clearance, 0.25);
/** A surface-mount pad at least this wide both ways is there to carry heat or current: it stays solid. */
const HEAT_PAD = 1.8;

function wantsRelief(zone: Zone, it: Obstacle): boolean {
  if (!it.pad || !it.net || zone.relief === 'none') return false;
  return it.pad.thru || (zone.relief === 'all' && it.pad.narrow < HEAT_PAD);
}

/** Spoke width: wide enough together to carry what the pad carries, narrow enough to solder. */
const spokeWidth = (narrow: number, min: number): number => Math.max(min, Math.min(1.2, Math.max(0.3 * narrow, Math.min(0.3, narrow))));

/** Shrink then grow back: necks and slivers thinner than the minimum width vanish. */
const withoutSlivers = (paths: Paths, w: number): Paths => offset(offset(paths, -w / 2), w / 2);

/** Rings as Clipper gives them (outer boundaries and holes, none crossing another), ready for "is there copper here?". */
interface Rings {
  pts: number[];
  box: Box;
}
function ringsOf(paths: Paths): Rings[] {
  return paths.map((path) => {
    const pts = fromPath(path);
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      x1 = Math.min(x1, pts[i]);
      x2 = Math.max(x2, pts[i]);
      y1 = Math.min(y1, pts[i + 1]);
      y2 = Math.max(y2, pts[i + 1]);
    }
    return { pts, box: [x1, y1, x2, y2] };
  });
}
/** In copper: inside an odd number of rings (an outer boundary, a hole in it, an island in the hole ...). */
function inRings(rings: Rings[], x: number, y: number): boolean {
  let n = 0;
  for (const r of rings) if (x >= r.box[0] && x <= r.box[2] && y >= r.box[1] && y <= r.box[3] && pointInPoly(x, y, r.pts)) n++;
  return n % 2 === 1;
}

/** One square of a fill, with what it was made from. */
interface Tile {
  key: string;
  /** Where copper may go, within the square and its rim: clear of other nets, slivers still in. */
  raw: Paths;
  /** The copper of the square before the spokes: gaps open round the pads that get them, slivers out. */
  open: Paths;
  rawRings?: Rings[];
  openRings?: Rings[];
}

/** What is remembered of a zone's fill, to make the next one from. */
interface Memo {
  /** What every square depends on: the zone, the rules, the board's edge, the pours it gives way to. */
  base: string;
  /** Everything on the zone's layer, which is all the fill can depend on: the same, and there is nothing to do. */
  sig: string;
  /** What is on the zone's own net: it decides which islands of copper are fed, and where spokes go. */
  fed: string;
  /** Where the zone may put copper before anything on the board is in its way, square by square with a rim. */
  cells: Map<string, Paths>;
  tiles: Map<string, Tile>;
  fill: ZoneFill;
  /** The pieces that were left out because nothing of the zone's net touches them: copper the day something does. */
  dead: ZoneFill;
  /** A number of its own for every fill that came out differently. */
  serial: number;
  copper?: Paths;
}

const memos = new Map<string, Memo>();
let serials = 0;
/** How many squares the last fills were made of, how many of those had to be worked out, and how often the fills of a board were gone through at all: for tests and for measuring. */
export const fillWork = { squares: 0, made: 0, boards: 0 };

/** Cut a shape into the squares it reaches, each with a rim of `rim` Clipper units: halves, and halves of those. */
function squaresOf(shape: Paths, rim: number, tile: number): Map<string, Paths> {
  const out = new Map<string, Paths>();
  if (!shape.length) return out;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const path of shape) {
    for (const pt of path) {
      x1 = Math.min(x1, pt.X);
      x2 = Math.max(x2, pt.X);
      y1 = Math.min(y1, pt.Y);
      y2 = Math.max(y2, pt.Y);
    }
  }
  const i0 = Math.floor(x1 / tile), i1 = Math.max(i0, Math.ceil(x2 / tile) - 1), j0 = Math.floor(y1 / tile), j1 = Math.max(j0, Math.ceil(y2 / tile) - 1);
  const within = (paths: Paths, a: number, b: number, c: number, d: number): Paths => clip(ClipperLib.ClipType.ctIntersection, paths, [rect(a * tile - rim, c * tile - rim, (b + 1) * tile + rim, (d + 1) * tile + rim)]);
  const go = (paths: Paths, a: number, b: number, c: number, d: number): void => {
    if (!paths.length) return;
    if (a === b && c === d) {
      out.set(`${a},${c}`, paths);
      return;
    }
    if (b - a >= d - c) {
      const mid = (a + b) >> 1;
      go(within(paths, a, mid, c, d), a, mid, c, d);
      go(within(paths, mid + 1, b, c, d), mid + 1, b, c, d);
    } else {
      const mid = (c + d) >> 1;
      go(within(paths, a, b, c, mid), a, b, c, mid);
      go(within(paths, a, b, mid + 1, d), a, b, mid + 1, d);
    }
  };
  go(shape, i0, i1, j0, j1);
  return out;
}

/** Which squares a box reaches when it is grown by `by` mm. */
function* squaresAt(box: Box, by: number, tileMm: number): Generator<string> {
  const i0 = Math.floor((box[0] - by) / tileMm), i1 = Math.floor((box[2] + by) / tileMm), j0 = Math.floor((box[1] - by) / tileMm), j1 = Math.floor((box[3] + by) / tileMm);
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) yield `${i},${j}`;
}

/**
 * The spokes across the gap round each pad that gets one: up to four, used only where they run
 * through clear copper all the way. A pad left with fewer than two gets its copper back, so
 * relief never cuts a pad off. `solid` is where copper may go, `main` the copper with the gaps open.
 */
function spokesFor(pads: Obstacle[], gap: number, minWidth: number, solid: (x: number, y: number) => boolean, main: (x: number, y: number) => boolean, area: (box: Box) => Paths): Paths {
  const ring = (it: Obstacle, by: number): Path => toPath(primOutline({ pts: it.prim.pts, r: it.prim.r + by }, 8));
  const OVERLAP = 0.06;
  const add: Paths = [];
  for (const it of pads) {
    const near = pads.filter((o) => o !== it && Math.hypot(o.x - it.x, o.y - it.y) < 12);
    const w = spokeWidth(it.pad!.narrow, minWidth);
    const spokes = (turn: number): Path[] => {
      const out: Path[] = [];
      for (let k = 0; k < 4; k++) {
        const a = ((it.pad!.rot + turn + k * 90) * Math.PI) / 180;
        const dx = Math.cos(a), dy = -Math.sin(a);
        // How far along this direction the gap ends.
        let lo = 0, hi = 40;
        for (let n = 0; n < 24; n++) {
          const mid = (lo + hi) / 2;
          if (primPointGap(it.prim, it.x + dx * mid, it.y + dy * mid) < gap) lo = mid;
          else hi = mid;
        }
        const at = (along: number, across: number): [number, number] => [it.x + dx * along - dy * across, it.y + dy * along + dx * across];
        const clear = [-0.45, 0, 0.45].every((s) => {
          const [ex, ey] = at(hi + OVERLAP, s * w);
          if (!main(ex, ey)) return false;
          for (let t = 1; t <= 4; t++) {
            const [bx, by] = at(hi - gap + (gap * t) / 4, s * w);
            if (!solid(bx, by) || near.some((o) => primPointGap(o.prim, bx, by) < gap * 0.5)) return false;
          }
          return true;
        });
        if (!clear) continue;
        // Start behind the pad's centre, so that the spokes meet there.
        out.push(toPath([at(-w / 2, -w / 2), at(hi + OVERLAP, -w / 2), at(hi + OVERLAP, w / 2), at(-w / 2, w / 2)].flat()));
      }
      return out;
    };
    const straight = spokes(0);
    const diagonal = straight.length < 4 ? spokes(45) : [];
    const best = diagonal.length > straight.length ? diagonal : straight;
    if (best.length >= 2) add.push(...best);
    else {
      const by = gap + OVERLAP + minWidth;
      add.push(...withoutSlivers(clip(ClipperLib.ClipType.ctIntersection, [ring(it, by)], area([it.box[0] - by, it.box[1] - by, it.box[2] + by, it.box[3] + by])), minWidth));
    }
  }
  return add;
}

interface Given {
  /** Where copper may be on the board at all: inside it, back from its edge and its cutouts, out of the bare areas. */
  boardArea: Paths;
  boardKey: string;
  /** Pads, tracks and vias on the zone's layer. */
  items: Obstacle[];
  /** Unplated holes. */
  holes: Obstacle[];
  /** Pours on other nets that take priority on this layer. */
  others: Memo[];
  /** Side of the squares, mm. */
  tile: number;
}

function fillOne(project: Project, zone: Zone, given: Given, before: Memo | undefined): Memo {
  const { items, holes, others, tile: tileMm } = given;
  const rules = project.board.rules;
  const clearance = zone.clearance ?? rules.clearance;
  const w = zoneMinWidth(project.board);
  const gap = reliefGap(clearance);
  const holeGap = Math.max(clearance, rules.edgeClearance);
  const base = JSON.stringify([zone.pts, zone.net, zone.layer, clearance, zone.relief ?? '', w, holeGap, tileMm, given.boardKey, others.map((o) => o.serial)]);
  const sig = `${base}\n${items.map((it) => it.key).join(';')}\n${holes.map((h) => h.key).join(';')}`;
  if (before && before.sig === sig) return before;
  const done = (fill: ZoneFill, cells: Map<string, Paths>, tiles: Map<string, Tile>, fed = '', dead: ZoneFill = []): Memo => ({ base, sig, fed, cells, tiles, fill, dead, serial: ++serials });
  if (zone.pts.length < 6 || !given.boardArea.length) return done([], new Map(), new Map());

  const tile = Math.round(tileMm * S);
  // What a square holds depends on the board up to this far beyond it: slivers are taken out over the minimum width.
  const rimMm = w + 0.05, rim = Math.round(rimMm * S);
  let cells: Map<string, Paths>;
  if (before && before.base === base) cells = before.cells;
  else {
    // Stay inside the board, back from its edge, and off the copper of pours on other nets that take priority on this layer.
    let allowed = clip(ClipperLib.ClipType.ctIntersection, [toPath(zone.pts)], given.boardArea);
    const taken = others.flatMap((o) => (o.copper ??= o.fill.flatMap((poly) => poly.map(toPath))));
    if (taken.length && allowed.length) allowed = clip(ClipperLib.ClipType.ctDifference, allowed, offset(taken, clearance));
    cells = squaresOf(allowed, rim, tile);
  }

  // Everything on another net, and unplated holes, is kept clear of; pads of its own net that get relief have a gap opened round them.
  const mine = items.filter((it) => it.net === zone.net);
  const relieved = mine.filter((it) => wantsRelief(zone, it));
  const inSquare = (list: Obstacle[], by: number): Map<string, Obstacle[]> => {
    const out = new Map<string, Obstacle[]>();
    for (const it of list) {
      for (const id of squaresAt(it.box, by + rimMm, tileMm)) {
        if (!cells.has(id)) continue;
        const at = out.get(id);
        if (at) at.push(it);
        else out.set(id, [it]);
      }
    }
    return out;
  };
  const others1 = inSquare(items.filter((it) => !(it.net && it.net === zone.net)), clearance);
  const holes1 = inSquare(holes, holeGap);
  const gaps1 = inSquare(relieved, gap);
  const outline = (it: Obstacle, by: number, steps: number): Path => toPath(primOutline({ pts: it.prim.pts, r: it.prim.r + by }, steps));
  const keys = (list: Obstacle[] | undefined): string => (list ? list.map((it) => it.key).join(';') : '');

  const tiles = new Map<string, Tile>();
  let same = before?.base === base;
  for (const [id, cell] of cells) {
    const ko = others1.get(id), hs = holes1.get(id), gs = gaps1.get(id);
    const key = `${keys(ko)}#${keys(hs)}#${keys(gs)}`;
    fillWork.squares++;
    const was = before?.base === base ? before.tiles.get(id) : undefined;
    if (was && was.key === key) {
      tiles.set(id, was);
      continue;
    }
    fillWork.made++;
    same = false;
    const keepOut: Paths = [];
    for (const it of ko ?? []) keepOut.push(outline(it, clearance, 6));
    for (const h of hs ?? []) keepOut.push(outline(h, holeGap, 6));
    const raw = keepOut.length ? clip(ClipperLib.ClipType.ctDifference, cell, keepOut) : cell;
    const cut = gs ? clip(ClipperLib.ClipType.ctDifference, raw, gs.map((it) => outline(it, gap, 8))) : raw;
    const [i, j] = id.split(',').map(Number);
    const open = clip(ClipperLib.ClipType.ctIntersection, withoutSlivers(cut, w), [rect(i * tile - SEAM, j * tile - SEAM, (i + 1) * tile + SEAM, (j + 1) * tile + SEAM)]);
    tiles.set(id, { key, raw, open });
  }

  // Every square as it was, and the same things on the zone's own net: something changed on the layer, but nothing
  // that this fill can tell. It is the fill it was, also to a pour that gives way to it.
  const fed = mine.map((it) => it.key).join(';');
  if (same && before && before.fed === fed) return { ...before, sig };

  const copper: Paths = [];
  for (const t of tiles.values()) for (const path of t.open) copper.push(path);
  if (relieved.length) {
    const at = (x: number, y: number): Tile | undefined => tiles.get(`${Math.floor(x / tileMm)},${Math.floor(y / tileMm)}`);
    const solid = (x: number, y: number): boolean => {
      const t = at(x, y);
      return !!t && inRings((t.rawRings ??= ringsOf(t.raw)), x, y);
    };
    const main = (x: number, y: number): boolean => {
      const t = at(x, y);
      return !!t && inRings((t.openRings ??= ringsOf(t.open)), x, y);
    };
    const area = (box: Box): Paths => {
      const out: Paths = [];
      for (const id of squaresAt(box, 0, tileMm)) for (const path of tiles.get(id)?.raw ?? []) out.push(path);
      return out;
    };
    for (const path of spokesFor(relieved, gap, w, solid, main, area)) copper.push(path);
  }

  const out: ZoneFill = [], dead: ZoneFill = [];
  for (const ex of toExPolygons(copper)) {
    const outer = fromPath(ex.outer);
    if (outer.length < 6) continue;
    const holesOut = ex.holes.map(fromPath).filter((h) => h.length >= 6);
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (let i = 0; i < outer.length; i += 2) {
      x1 = Math.min(x1, outer[i]);
      x2 = Math.max(x2, outer[i]);
      y1 = Math.min(y1, outer[i + 1]);
      y2 = Math.max(y2, outer[i + 1]);
    }
    // An island touching nothing on its own net is dead copper: it is left out, and kept apart for whoever
    // wants to know where copper would be once something of the net reaches it (the router, to get there).
    const inside = (x: number, y: number) => x >= x1 && x <= x2 && y >= y1 && y <= y2 && pointInPoly(x, y, outer) && !holesOut.some((h) => pointInPoly(x, y, h));
    // A track feeds the pour if its middle or either end is in it.
    const live = mine.some((it) => inside(it.x, it.y) || (!it.pad && it.prim.pts.length === 4 && (inside(it.prim.pts[0], it.prim.pts[1]) || inside(it.prim.pts[2], it.prim.pts[3]))));
    (live ? out : dead).push([outer, ...holesOut]);
  }
  return done(out, cells, tiles, fed, dead);
}

let cache: { board: Board; footprints: Project['footprints']; fills: Map<string, ZoneFill>; dead?: Map<string, ZoneFill> } | null = null;

/** Fill of every zone on the board, keyed by zone id. Remembered until the board changes, and then made from what is still true of it. */
export function zoneFills(project: Project): Map<string, ZoneFill> {
  const board = project.board;
  if (cache && cache.board === board && cache.footprints === project.footprints) return cache.fills;
  const { fills, dead } = fillsOf(project, TILE);
  cache = { board, footprints: project.footprints, fills, dead };
  return fills;
}

/**
 * Per zone, the pieces of its fill that are left out because nothing of its net touches them yet: a pour
 * on a layer where its net has no pad has no copper at all, and this is where it would have it. A via
 * or a track of the net that ends in such a piece makes it copper.
 */
export function unfedFills(project: Project): Map<string, ZoneFill> {
  zoneFills(project);
  // Fills handed over from the background come without them: worked out here then, from what is remembered.
  return (cache!.dead ??= fillsOf(project, TILE).dead);
}

/** Fills worked out elsewhere (in the background, by the same code) for this very board: asked for here again, they are known. */
export function rememberFills(project: Project, fills: Map<string, ZoneFill>): void {
  cache = { board: project.board, footprints: project.footprints, fills };
}

/** The same worked out for the whole board at once, with nothing remembered: what the squares have to add up to. Slow; for tests. */
export const fillWhole = (project: Project): Map<string, ZoneFill> => fillsOf(project, 1e6, false).fills;

function fillsOf(project: Project, tile: number, remember = true): { fills: Map<string, ZoneFill>; dead: Map<string, ZoneFill> } {
  const board = project.board;
  const fills = new Map<string, ZoneFill>(), dead = new Map<string, ZoneFill>();
  if (!board.zones.length) return { fills, dead };
  fillWork.boards++;
  const outline = outlineToPoly(board.outline, 0.01);
  let boardArea: Paths = outline.length >= 6 ? offset([toPath(outline)], -board.rules.edgeClearance) : [];
  const cutouts = board.cutouts.filter((c) => c.pts.length >= 2).map((c) => outlineToPoly(c, 0.01));
  const bare = keepoutAreas(project).map((k) => k.pts);
  if (bare.length && boardArea.length) boardArea = clip(ClipperLib.ClipType.ctDifference, boardArea, bare.map(toPath));
  if (cutouts.length && boardArea.length) boardArea = clip(ClipperLib.ClipType.ctDifference, boardArea, offset(cutouts.map(toPath), board.rules.edgeClearance));
  const boardKey = JSON.stringify([outline, cutouts, bare, board.rules.edgeClearance]);
  const fpCache = new Map<string, FootprintDef | undefined>();
  const fpOf = (id: string) => {
    if (!fpCache.has(id)) fpCache.set(id, findFootprint(project, id));
    return fpCache.get(id);
  };
  // What is on each layer, worked out once however many pours lie on it.
  const holes: Obstacle[] = [];
  const pads = new Map<CopperLayer, Obstacle[]>();
  const layers = new Set(board.zones.filter((z) => !z.keepout).map((z) => z.layer));
  for (const l of layers) pads.set(l, []);
  for (const c of board.components) {
    const fp = fpOf(c.footprintId);
    for (const pad of fp?.pads ?? []) {
      if (pad.type === 'npth') {
        const h = padHole(c, pad);
        if (h) holes.push(obstacle('', h, 0, 0));
        continue;
      }
      const on = padLayers(c, pad, board.copperLayers).filter((l) => layers.has(l));
      if (!on.length) continue;
      const prim = padPrim(c, pad);
      const n = prim.pts.length / 2;
      let x = 0, y = 0;
      for (let i = 0; i < prim.pts.length; i += 2) {
        x += prim.pts[i] / n;
        y += prim.pts[i + 1] / n;
      }
      const it = obstacle(c.padNets[pad.number] ?? '', prim, x, y, { rot: fpRot(c, pad.rot ?? 0), thru: pad.type === 'thru', narrow: Math.min(pad.w, pad.h) });
      for (const l of on) pads.get(l)!.push(it);
    }
  }
  const vias = board.vias.map((v) => obstacle(v.net, viaPrim(v), v.x, v.y));
  const onLayer = new Map<CopperLayer, Obstacle[]>();
  const itemsOn = (layer: CopperLayer): Obstacle[] => {
    let items = onLayer.get(layer);
    if (!items) {
      items = [...pads.get(layer)!];
      for (const t of board.tracks) if (t.layer === layer) items.push(obstacle(t.net, trackPrim(t), (t.x1 + t.x2) / 2, (t.y1 + t.y2) / 2));
      for (const v of vias) items.push(v);
      onLayer.set(layer, items);
    }
    return items;
  };
  // Where pours of different nets overlap on a layer, the smaller outline wins and the
  // larger one flows round its copper at the rule clearance (an island of supply copper
  // inside a ground plane, say). Fill smallest first so each can avoid those before it.
  const order = board.zones.map((zone, i) => ({ zone, i, area: Math.abs(ringArea(zone.pts)) })).sort((a, b) => a.area - b.area || a.i - b.i);
  const done: { zone: Zone; memo: Memo }[] = [];
  for (const { zone } of order) {
    if (zone.keepout) {
      fills.set(zone.id, []);
      continue;
    }
    const others = done.filter((o) => o.zone.layer === zone.layer && !(zone.net && o.zone.net === zone.net)).map((o) => o.memo);
    const memo = fillOne(project, zone, { boardArea, boardKey, items: itemsOn(zone.layer), holes, others, tile }, remember ? memos.get(zone.id) : undefined);
    if (remember) {
      // The one used last is the last to be forgotten.
      memos.delete(zone.id);
      memos.set(zone.id, memo);
      if (memos.size > 24) memos.delete(memos.keys().next().value!);
    }
    fills.set(zone.id, memo.fill);
    if (memo.dead.length) dead.set(zone.id, memo.dead);
    done.push({ zone, memo });
  }
  return { fills, dead };
}

/** True when the point is in the copper of a fill (inside an outer boundary and in none of its holes). */
export function pointInFill(fill: ZoneFill, x: number, y: number): number {
  for (let i = 0; i < fill.length; i++) {
    const [outer, ...holes] = fill[i];
    if (pointInPoly(x, y, outer) && !holes.some((h) => pointInPoly(x, y, h))) return i;
  }
  return -1;
}

const ringBoxes = new WeakMap<number[][], Box[]>();
/**
 * What of one piece of a fill lies in some boxes (x1, y1, x2, y2), as pieces of its own: each its outline, then
 * its holes. Boxes that reach into each other are one window, as large as both together. Holes that lie wholly
 * elsewhere are not looked at, so that a window into a plane costs what the window holds and not what the plane does.
 */
export function fillWithin(region: number[][], within: readonly Box[]): number[][][] {
  let boxes = ringBoxes.get(region);
  if (!boxes) {
    boxes = region.map((ring): Box => {
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      for (let i = 0; i < ring.length; i += 2) {
        x1 = Math.min(x1, ring[i]);
        x2 = Math.max(x2, ring[i]);
        y1 = Math.min(y1, ring[i + 1]);
        y2 = Math.max(y2, ring[i + 1]);
      }
      return [x1, y1, x2, y2];
    });
    ringBoxes.set(region, boxes);
  }
  const subject: Paths = [];
  region.forEach((ring, r) => {
    const b = boxes![r];
    if (r === 0 || within.some((box) => b[0] <= box[2] && b[2] >= box[0] && b[1] <= box[3] && b[3] >= box[1])) subject.push(toPath(ring));
  });
  const c = new ClipperLib.Clipper();
  c.AddPaths(subject, ClipperLib.PolyType.ptSubject, true);
  for (const box of within) c.AddPath(rect(Math.round(box[0] * S), Math.round(box[1] * S), Math.round(box[2] * S), Math.round(box[3] * S)), ClipperLib.PolyType.ptClip, true);
  const tree = new ClipperLib.PolyTree();
  // Outline and holes as they come, whichever way round they run.
  c.Execute(ClipperLib.ClipType.ctIntersection, tree, ClipperLib.PolyFillType.pftEvenOdd, ClipperLib.PolyFillType.pftNonZero);
  return ClipperLib.JS.PolyTreeToExPolygons(tree).map((ex) => [fromPath(ex.outer), ...ex.holes.map(fromPath).filter((h) => h.length >= 6)]).filter((piece) => piece[0].length >= 6);
}

/** How far beyond itself a shape still counts as touching copper: across the gap that thermal relief opens round a pad. */
const TOUCH = 0.3;

/**
 * How wide one piece of a fill is at its narrowest on the way between shapes that lie in it (pads, vias):
 * the largest width, up to `most`, at which they all still hang together once everything narrower has
 * been taken away, and which of them come off first beyond that (none when `most` is reached). Copper
 * that carries a current is as good as its narrowest place; a track says its width, a pour has to be asked.
 */
export function narrowestBetween(region: number[][], shapes: readonly Prim[], most: number): { width: number; apart: number[] } {
  if (shapes.length < 2) return { width: most, apart: [] };
  const piece = region.map(toPath);
  /**
   * The shapes sorted by what still hangs together at this width, the largest lot first. Two of them hang
   * together when a disc that wide can be pushed from the one to the other through the copper: when they
   * touch one and the same piece of what is left once the copper is taken back by half the width all
   * round. (Growing what is left back out and looking at that would not do: the two sides of a short
   * neck meet again in the middle of it, though nothing that wide gets through.)
   */
  const lots = (w: number): number[][] => {
    const left = toExPolygons(w > 0 ? offset(piece, -w / 2) : piece);
    const reach = shapes.map((q) => toPath(primOutline({ pts: q.pts, r: q.r + TOUCH + w / 2 }, 6)));
    // Each a lot by itself, until two are found on one piece: one that touches nothing any more stays alone.
    const lot = shapes.map((_, i) => i);
    const find = (i: number): number => (lot[i] === i ? i : (lot[i] = find(lot[i])));
    for (const ex of left) {
      const sub = [ex.outer, ...ex.holes];
      let first = -1;
      reach.forEach((path, i) => {
        if (!clip(ClipperLib.ClipType.ctIntersection, sub, [path]).length) return;
        if (first < 0) first = i;
        else lot[find(i)] = find(first);
      });
    }
    const out = new Map<number, number[]>();
    shapes.forEach((_, i) => out.set(find(i), [...(out.get(find(i)) ?? []), i]));
    return [...out.values()].sort((x, y) => y.length - x.length);
  };
  if (lots(most).length === 1) return { width: most, apart: [] };
  let lo = 0, hi = most, apart: number[] = [];
  for (let n = 0; n < 7; n++) {
    const mid = (lo + hi) / 2, at = lots(mid);
    if (at.length === 1) lo = mid;
    else {
      hi = mid;
      apart = at.slice(1).flat();
    }
  }
  return { width: lo, apart };
}

let filledCache: { project: Project; out: Project } | null = null;

/**
 * The same project with every zone's computed fill attached as `filled`, for
 * consumers that read it from there (Gerber export, 3D texture). The project
 * itself is left untouched.
 */
export function withZoneFills(project: Project): Project {
  if (!project.board.zones.length) return project;
  if (filledCache && filledCache.project === project) return filledCache.out;
  const fills = zoneFills(project);
  const out: Project = { ...project, board: { ...project.board, zones: project.board.zones.map((z) => ({ ...z, filled: fills.get(z.id) ?? [] })) } };
  filledCache = { project, out };
  return out;
}

/** SVG path data for a fill, holes cut with the even-odd rule. */
export function fillSvgPath(fill: ZoneFill): string {
  let d = '';
  for (const region of fill) {
    for (const ring of region) {
      d += `M${ring[0].toFixed(4)} ${ring[1].toFixed(4)}`;
      for (let i = 2; i < ring.length; i += 2) d += `L${ring[i].toFixed(4)} ${ring[i + 1].toFixed(4)}`;
      d += 'Z';
    }
  }
  return d;
}
