// Outlines for copper areas that are said, not drawn: round a group of pads, or along a line.
// A person draws a pour corner by corner; a tool is told "these pads, with half a millimetre
// round them" or "from here to there, 3 mm wide", and this turns that into the corners.
import ClipperLib, { type Path, type Paths } from 'clipper-lib';
import { type Prim, primOutline } from './shapes';

/** Integer units per millimetre inside Clipper (0.1 micron), as in zones.ts. */
const S = 10000;
/** How far a rounded corner may be off the true arc, mm: coarse, so that an outline stays a few dozen corners. */
const ARC = 0.03;

const toPath = (pts: number[]): Path => {
  const out: Path = [];
  for (let i = 0; i < pts.length; i += 2) out.push({ X: Math.round(pts[i] * S), Y: Math.round(pts[i + 1] * S) });
  return out;
};
/** Corners in mm, rounded to the micron: an outline is kept in the project and read by people. */
const fromPath = (p: Path): number[] => p.flatMap((q) => [Math.round(q.X / 10) / 1000, Math.round(q.Y / 10) / 1000]);
const area = (p: Path): number => Math.abs(ClipperLib.JS.AreaOfPolygon(p));
const largest = (paths: Paths): number[] => (paths.length ? fromPath(paths.reduce((a, b) => (area(b) > area(a) ? b : a))) : []);

/** The smallest outline without a dent that holds all these points (x, y pairs). */
export function hull(pts: number[]): number[] {
  const p: [number, number][] = [];
  for (let i = 0; i < pts.length; i += 2) p.push([pts[i], pts[i + 1]]);
  p.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p.flat();
  const turn = (o: [number, number], a: [number, number], b: [number, number]): number => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list: [number, number][]): [number, number][] => {
    const out: [number, number][] = [];
    for (const q of list) {
      while (out.length >= 2 && turn(out[out.length - 2], out[out.length - 1], q) <= 0) out.pop();
      out.push(q);
    }
    return out.slice(0, -1);
  };
  return [...half(p), ...half([...p].reverse())].flat();
}

/**
 * An outline that takes these shapes in with `margin` mm round them: their hull, grown by that
 * much with round corners. Empty when there is nothing to go round.
 */
export function outlineAround(prims: readonly Prim[], margin: number): number[] {
  const h = hull(prims.flatMap((q) => primOutline(q, 4)));
  const co = new ClipperLib.ClipperOffset(2, ARC * S);
  // One pad no wider than a line still has a hull of two points: a closed line then, which grows to a slot.
  co.AddPath(toPath(h), ClipperLib.JoinType.jtRound, h.length >= 6 ? ClipperLib.EndType.etClosedPolygon : ClipperLib.EndType.etClosedLine);
  const out: Paths = [];
  co.Execute(out, Math.max(margin, 0.01) * S);
  return largest(out);
}

/** A strip `width` mm wide along a line of points (x, y pairs), with round ends and corners. */
export function outlineAlong(line: number[], width: number): number[] {
  if (line.length < 4) return [];
  const co = new ClipperLib.ClipperOffset(2, ARC * S);
  co.AddPath(toPath(line), ClipperLib.JoinType.jtRound, ClipperLib.EndType.etOpenRound);
  const out: Paths = [];
  co.Execute(out, (width / 2) * S);
  return largest(out);
}
