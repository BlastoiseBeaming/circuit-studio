// Copper pours. A zone is an outline the user draws on one copper layer for
// one net; the fill is what is left of it after keeping clear of the board
// edge, of every pad, track, via and hole that is not on that net, and of
// smaller pours on other nets that overlap it on the same layer. Pads on its
// own net are joined solidly or by thermal relief spokes (Zone.relief).
//
// Fills are never stored in the project. They are derived from the board, so
// they cannot go stale when a part or track moves: everything that needs them
// (the editor, connectivity, the rule check, the Gerber export, the 3D view)
// asks for them here, and the result is cached per board state.
import ClipperLib, { type ExPolygon, type Path, type Paths } from 'clipper-lib';
import type { Board, FootprintDef, Project, Zone } from './types';
import { fpRot, outlineToPoly, pointInPoly } from './geom';
import { type Prim, padHole, padLayers, padPrim, primOutline, primPointGap, trackPrim, viaPrim } from './shapes';
import { keepoutAreas } from './keepout';
import { findFootprint } from '../library';

/** Fill of one zone: polygons, each [outer, hole, hole...] as flat x,y arrays. */
export type ZoneFill = number[][][];

/** Integer units per millimetre inside Clipper (0.1 micron). */
const S = 10000;
const ARC_TOL = 0.005 * S;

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

/** Sort loose paths into outer boundaries with their holes. */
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

interface Obstacle {
  net: string;
  prim: Prim;
  /** Point that must lie in copper for the item to count as joined to a fill. */
  x: number;
  y: number;
  /** Pads only: how the pad is turned, for its relief spokes, and whether it has a plated hole. */
  pad?: { rot: number; thru: boolean; narrow: number };
}

/** Narrowest copper a fill is allowed to leave (thin slivers peel off in etching). */
export const zoneMinWidth = (board: Board): number => Math.max(board.rules.minTrackWidth, 0.15);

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

/** A quick "is there copper here?" for many points: rings whose extent misses the point are skipped. */
function copperTest(paths: Paths): (x: number, y: number) => boolean {
  const regions = toExPolygons(paths).map((ex) => [ex.outer, ...ex.holes].map((ring) => {
    const pts = fromPath(ring);
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      x1 = Math.min(x1, pts[i]);
      x2 = Math.max(x2, pts[i]);
      y1 = Math.min(y1, pts[i + 1]);
      y2 = Math.max(y2, pts[i + 1]);
    }
    return { pts, x1, y1, x2, y2 };
  }));
  return (x, y) => regions.some((rings) => rings.every((r, i) => (x >= r.x1 && x <= r.x2 && y >= r.y1 && y <= r.y2 && pointInPoly(x, y, r.pts)) === (i === 0)));
}

/**
 * Open a gap round each pad and bridge it with up to four spokes, and clear
 * the result of slivers. `area` is where copper may go. A spoke is used only
 * where it runs through clear copper all the way; a pad left with fewer than two
 * stays solid, so relief never cuts a pad off.
 */
function relieve(area: Paths, pads: Obstacle[], gap: number, minWidth: number): Paths {
  const ring = (it: Obstacle, by: number): Path => toPath(primOutline({ pts: it.prim.pts, r: it.prim.r + by }, 8));
  const open = withoutSlivers(clip(ClipperLib.ClipType.ctDifference, area, pads.map((it) => ring(it, gap))), minWidth);
  const solid = copperTest(area), main = copperTest(open);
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
    else add.push(...withoutSlivers(clip(ClipperLib.ClipType.ctIntersection, [ring(it, gap + OVERLAP + minWidth)], area), minWidth));
  }
  return clip(ClipperLib.ClipType.ctUnion, [...open, ...add], []);
}

function fillOne(project: Project, zone: Zone, boardArea: Paths, items: Obstacle[], holes: Prim[], otherPours: Paths): ZoneFill {
  if (zone.pts.length < 6) return [];
  const rules = project.board.rules;
  const clearance = zone.clearance ?? rules.clearance;
  // Stay inside the board, back from its edge.
  let area = clip(ClipperLib.ClipType.ctIntersection, [toPath(zone.pts)], boardArea);
  if (!area.length) return [];
  // Keep clear of everything on another net, and of unplated holes.
  const keepOut: Paths = [];
  for (const it of items) {
    if (it.net && it.net === zone.net) continue;
    keepOut.push(toPath(primOutline({ pts: it.prim.pts, r: it.prim.r + clearance }, 6)));
  }
  for (const h of holes) keepOut.push(toPath(primOutline({ pts: h.pts, r: h.r + Math.max(clearance, rules.edgeClearance) }, 6)));
  if (keepOut.length) area = clip(ClipperLib.ClipType.ctDifference, area, keepOut);
  // And of the copper of pours on other nets that take priority on this layer.
  if (otherPours.length) area = clip(ClipperLib.ClipType.ctDifference, area, offset(otherPours, clearance));
  const w = zoneMinWidth(project.board);
  const mine = items.filter((it) => it.net === zone.net);
  const relieved = mine.filter((it) => wantsRelief(zone, it));
  area = relieved.length ? relieve(area, relieved, reliefGap(clearance), w) : withoutSlivers(area, w);
  const out: ZoneFill = [];
  for (const ex of toExPolygons(area)) {
    const outer = fromPath(ex.outer);
    if (outer.length < 6) continue;
    const holesOut = ex.holes.map(fromPath).filter((h) => h.length >= 6);
    // An island touching nothing on its own net is dead copper: drop it.
    const inside = (x: number, y: number) => pointInPoly(x, y, outer) && !holesOut.some((h) => pointInPoly(x, y, h));
    // A track feeds the pour if its middle or either end is in it.
    const live = mine.some((it) => inside(it.x, it.y) || (!it.pad && it.prim.pts.length === 4 && (inside(it.prim.pts[0], it.prim.pts[1]) || inside(it.prim.pts[2], it.prim.pts[3]))));
    if (live) out.push([outer, ...holesOut]);
  }
  return out;
}

let cache: { board: Board; footprints: Project['footprints']; fills: Map<string, ZoneFill> } | null = null;

/** Fill of every zone on the board, keyed by zone id. Cached until the board changes. */
export function zoneFills(project: Project): Map<string, ZoneFill> {
  const board = project.board;
  if (cache && cache.board === board && cache.footprints === project.footprints) return cache.fills;
  const fills = new Map<string, ZoneFill>();
  if (board.zones.length) {
    const outline = outlineToPoly(board.outline, 0.01);
    let boardArea: Paths = outline.length >= 6 ? offset([toPath(outline)], -board.rules.edgeClearance) : [];
    const cutouts = board.cutouts.filter((c) => c.pts.length >= 2).map((c) => toPath(outlineToPoly(c, 0.01)));
    const bare = keepoutAreas(project).map((k) => toPath(k.pts));
    if (bare.length && boardArea.length) boardArea = clip(ClipperLib.ClipType.ctDifference, boardArea, bare);
    if (cutouts.length && boardArea.length) boardArea = clip(ClipperLib.ClipType.ctDifference, boardArea, offset(cutouts, board.rules.edgeClearance));
    const fpCache = new Map<string, FootprintDef | undefined>();
    const fpOf = (id: string) => {
      if (!fpCache.has(id)) fpCache.set(id, findFootprint(project, id));
      return fpCache.get(id);
    };
    // Where pours of different nets overlap on a layer, the smaller outline wins and the
    // larger one flows round its copper at the rule clearance (an island of supply copper
    // inside a ground plane, say). Fill smallest first so each can avoid those before it.
    const order = board.zones.map((zone, i) => ({ zone, i, area: Math.abs(ringArea(zone.pts)) })).sort((a, b) => a.area - b.area || a.i - b.i);
    const done: { zone: Zone; copper: Paths }[] = [];
    for (const { zone } of order) {
      if (zone.keepout) {
        fills.set(zone.id, []);
        continue;
      }
      const items: Obstacle[] = [];
      const holes: Prim[] = [];
      for (const c of board.components) {
        const fp = fpOf(c.footprintId);
        for (const pad of fp?.pads ?? []) {
          if (pad.type === 'npth') {
            const h = padHole(c, pad);
            if (h) holes.push(h);
            continue;
          }
          if (!padLayers(c, pad, board.copperLayers).includes(zone.layer)) continue;
          const prim = padPrim(c, pad);
          const n = prim.pts.length / 2;
          let x = 0, y = 0;
          for (let i = 0; i < prim.pts.length; i += 2) {
            x += prim.pts[i] / n;
            y += prim.pts[i + 1] / n;
          }
          items.push({ net: c.padNets[pad.number] ?? '', prim, x, y, pad: { rot: fpRot(c, pad.rot ?? 0), thru: pad.type === 'thru', narrow: Math.min(pad.w, pad.h) } });
        }
      }
      for (const t of board.tracks) if (t.layer === zone.layer) items.push({ net: t.net, prim: trackPrim(t), x: (t.x1 + t.x2) / 2, y: (t.y1 + t.y2) / 2 });
      for (const v of board.vias) items.push({ net: v.net, prim: viaPrim(v), x: v.x, y: v.y });
      const others = done.filter((o) => o.zone.layer === zone.layer && !(zone.net && o.zone.net === zone.net)).flatMap((o) => o.copper);
      const fill = boardArea.length ? fillOne(project, zone, boardArea, items, holes, others) : [];
      fills.set(zone.id, fill);
      done.push({ zone, copper: fill.flatMap((poly) => poly.map(toPath)) });
    }
  }
  cache = { board, footprints: project.footprints, fills };
  return fills;
}

/** True when the point is in the copper of a fill (inside an outer boundary and in none of its holes). */
export function pointInFill(fill: ZoneFill, x: number, y: number): number {
  for (let i = 0; i < fill.length; i++) {
    const [outer, ...holes] = fill[i];
    if (pointInPoly(x, y, outer) && !holes.some((h) => pointInPoly(x, y, h))) return i;
  }
  return -1;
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
