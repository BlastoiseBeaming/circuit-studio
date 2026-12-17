// Areas where no copper may be, on any layer: below an antenna, which belongs to
// the part and travels with it, or drawn on the board by hand (a zone with
// `keepout`). Pours flow round them, the router and the finishing steps stay out,
// and the rule check reports whatever is in them all the same.
import type { FootprintDef, Project } from './types';
import { fpToWorld, pointInPoly, polyBBox } from './geom';
import { type Prim, primBBox, primSegGap } from './shapes';
import { findFootprint } from '../library';

export interface KeepoutArea {
  pts: number[];
  /** The part or zone it belongs to. */
  id: string;
  /** Reference of the part; absent for an area drawn by hand. */
  ref?: string;
}

export function keepoutAreas(project: Pick<Project, 'board' | 'footprints'>): KeepoutArea[] {
  const out: KeepoutArea[] = [];
  for (const z of project.board.zones) if (z.keepout && z.pts.length >= 6) out.push({ pts: z.pts, id: z.id });
  for (const c of project.board.components) {
    for (const pts of findFootprint(project, c.footprintId)?.keepouts ?? []) {
      const world: number[] = [];
      for (let i = 0; i < pts.length; i += 2) {
        const p = fpToWorld(c, pts[i], pts[i + 1]);
        world.push(p.x, p.y);
      }
      out.push({ pts: world, id: c.id, ref: c.ref });
    }
  }
  return out;
}

/** Does this copper reach into the area? Touching its edge is allowed. */
export function reachesInto(prim: Prim, pts: number[], slack = 5e-4): boolean {
  const a = primBBox(prim), b = polyBBox(pts);
  if (a.x1 > b.x2 - slack || a.x2 < b.x1 + slack || a.y1 > b.y2 - slack || a.y2 < b.y1 + slack) return false;
  if (pointInPoly(prim.pts[0], prim.pts[1], pts)) return true;
  // A pad larger than the area can lie right across it.
  if (prim.pts.length >= 6 && pointInPoly(pts[0], pts[1], prim.pts)) return true;
  for (let i = 0; i < pts.length; i += 2) {
    const j = (i + 2) % pts.length;
    if (primSegGap(prim, pts[i], pts[i + 1], pts[j], pts[j + 1]) < -slack) return true;
  }
  return false;
}

/**
 * The antenna end of a radio module, as an area without copper in footprint coordinates: the part of the
 * body that lies well beyond the last pads. Null when the part is no such module, or has a socket for an
 * antenna instead (those have pads all round).
 */
export function antennaArea(fp: FootprintDef): number[] | null {
  if (!/WROOM|WROVER|ESP32-?\w*-MINI|ESP-?(01|07|12)|(WIFI|WIREL|BULE|BLUE)\w*-SMD|RADIO ?MODULE/i.test(`${fp.id} ${fp.name} ${fp.description ?? ''}`)) return null;
  const body = fp.model?.solids.find((s) => s.kind === 'box');
  if (body?.kind !== 'box' || body.rot || body.w * body.l < 60 || fp.pads.length < 8) return null;
  const x1 = body.x - body.w / 2, x2 = body.x + body.w / 2, y1 = body.y - body.l / 2, y2 = body.y + body.l / 2;
  const p = { x1: Math.min(...fp.pads.map((q) => q.x - q.w / 2)), x2: Math.max(...fp.pads.map((q) => q.x + q.w / 2)), y1: Math.min(...fp.pads.map((q) => q.y - q.h / 2)), y2: Math.max(...fp.pads.map((q) => q.y + q.h / 2)) };
  const free = [{ d: p.y1 - y1, box: [x1, y1, x2, p.y1 - 0.5] }, { d: y2 - p.y2, box: [x1, p.y2 + 0.5, x2, y2] }, { d: p.x1 - x1, box: [x1, y1, p.x1 - 0.5, y2] }, { d: x2 - p.x2, box: [p.x2 + 0.5, y1, x2, y2] }].sort((a, b) => b.d - a.d)[0];
  // On the other sides the pads come out at the edge of the body.
  if (free.d < 4) return null;
  const r = (v: number): number => Math.round(v * 1000) / 1000, [a, b, c, d] = free.box.map(r);
  return [a, b, c, b, c, d, a, d];
}

/** Which way a part's copper-free end points, in footprint coordinates, or null when it has none. */
export function keepoutFront(fp: FootprintDef): [number, number] | null {
  const area = fp.keepouts?.[0], pads = fp.pads.filter((p) => p.type !== 'npth');
  if (!area || !pads.length) return null;
  const b = polyBBox(area);
  const dx = (b.x1 + b.x2) / 2 - pads.reduce((s, p) => s + p.x, 0) / pads.length, dy = (b.y1 + b.y2) / 2 - pads.reduce((s, p) => s + p.y, 0) / pads.length;
  return Math.abs(dx) > Math.abs(dy) ? [Math.sign(dx), 0] : [0, Math.sign(dy)];
}
