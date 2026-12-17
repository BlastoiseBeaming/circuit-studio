// Moves parts on the board together with what is connected to them: the tracks at
// their pads stretch along instead of staying behind.
//
// Every track that ends at something moving is followed to the first thing that stays
// where it is (a pad, a via, a branch). That stretch is laid again: the first pieces
// keep their shape and travel with the part, and the rest is joined up with straight
// and 45 degree pieces, in the way that changes least and breaks no clearance rule. A via
// that only serves the part, such as one down to the ground plane, travels too. Where
// there is no clean way the connection is left open, for the person or the autorouter;
// nothing is ever laid that the rule check would complain about.
import { produce } from 'immer';
import type { BoardComponent, CopperLayer, Project, Track, Vec, Via } from '../core/types';
import { closestOnSeg, fpToWorld, lineIntersection, pointInPoly, ptKey, rotatePt, samePt, worldToFp } from '../core/geom';
import { copperItems, type CopperItem } from '../core/board';
import { boardHoles } from '../core/drc';
import { type Prim, copperLayers, primBBox, primContains, primGap, trackPrim, viaPrim } from '../core/shapes';
import { uid } from '../core/ids';
import { roomOn } from './powerCopper';

/** Copper this close counts as touching, as everywhere else. */
const TOUCH = 0.005;
const SLACK = 5e-4;
/** Ways tried per connection, cheapest first, before it is given up. */
const TRIES = 80;
/** Longest run of corners looked at on the way to the fixed end. */
const REACH = 10;

export type Move = { dx: number; dy: number } | { px: number; py: number; deg: number };

const r4 = (v: number): number => Math.round(v * 1e4) / 1e4;
const mapOf = (m: Move) => (x: number, y: number): Vec => {
  if ('dx' in m) return { x: r4(x + m.dx), y: r4(y + m.dy) };
  const p = rotatePt(x - m.px, y - m.py, m.deg);
  return { x: r4(m.px + p.x), y: r4(m.py + p.y) };
};

type Kind = 'attached' | 'anchored' | 'plain';
/** A stretch of a track between two places where something joins it. */
interface Piece {
  from: Track;
  a: string;
  b: string;
  pa: Vec;
  pb: Vec;
  used?: boolean;
}
interface Chain {
  net: string;
  layer: CopperLayer;
  /** From the moving end to the fixed one. */
  pts: Vec[];
  widths: number[];
  pieces: Piece[];
  /** Both ends move. */
  rigid: boolean;
  /** A via at the far end that serves nothing else. */
  via?: Via;
  length: number;
}

const lengthOf = (pts: Vec[]): number => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p.x - pts[i].x, p.y - pts[i].y), 0);

/**
 * Get ready to move these objects (parts, tracks, vias). The returned function gives the tracks
 * and vias of the board for a move; `moved` is the board with the objects already in their new place.
 */
export function prepareFollow(before: Project, ids: ReadonlySet<string>): (moved: Project, m: Move) => { tracks: Track[]; vias: Via[] } {
  const board = before.board;
  const items = copperItems(before);
  const all = copperLayers(board.copperLayers);
  const moving = items.filter((i) => i.net && ids.has(i.id));
  const nets = new Set(moving.map((i) => i.net));
  // A via sitting in a moving pad belongs to it.
  const carried = board.vias.filter((v) => !ids.has(v.id) && moving.some((m) => m.kind === 'pad' && m.net === v.net && primContains(m.prim, v.x, v.y)));
  const carriedIds = new Set(carried.map((v) => v.id));
  const pull = [...moving, ...items.filter((i) => carriedIds.has(i.id))];
  const isMoving = new Set(pull.map((i) => i.key));
  const near = items.filter((i) => nets.has(i.net));
  const touching = (a: CopperItem, b: CopperItem): boolean => a.net === b.net && a.layers.some((l) => b.layers.includes(l))
    && a.bbox.x1 <= b.bbox.x2 + TOUCH && b.bbox.x1 <= a.bbox.x2 + TOUCH && a.bbox.y1 <= b.bbox.y2 + TOUCH && b.bbox.y1 <= a.bbox.y2 + TOUCH && primGap(a.prim, b.prim) <= TOUCH;

  // Cut the resting tracks of these nets wherever something joins them.
  const kinds = new Map<string, Kind>();
  const pieces: Piece[] = [];
  const rank = { attached: 2, anchored: 1, plain: 0 };
  const note = (key: string, kind: Kind): void => {
    if (rank[kind] >= rank[kinds.get(key) ?? 'plain']) kinds.set(key, kind);
  };
  const nodeKey = (t: Track, x: number, y: number): string => `${t.net}|${t.layer}|${ptKey(x, y)}`;
  const ends = new Map<string, number>();
  for (const t of board.tracks) if (nets.has(t.net)) for (const k of [nodeKey(t, t.x1, t.y1), nodeKey(t, t.x2, t.y2)]) ends.set(k, (ends.get(k) ?? 0) + 1);
  /**
   * The end of one track, at a corner with another, that merely overlaps a third one beside it because both are
   * wide. That is no junction: they are joined elsewhere. On the third one's centre line it would be one.
   */
  const brushes = (t: Track, x: number, y: number, ax: number, ay: number, bx: number, by: number): boolean =>
    (ends.get(nodeKey(t, x, y)) ?? 0) > 1 && closestOnSeg(x, y, ax, ay, bx, by).d > 0.02;
  /** A pad or via that stays holds on to what ends on it, also when a track that ends there too is moved away. */
  const held = (t: Track, x: number, y: number): boolean => near.some((i) => i.kind !== 'track' && !isMoving.has(i.key) && i.net === t.net && i.layers.includes(t.layer) && primContains(i.prim, x, y, TOUCH));
  for (const t of board.tracks) {
    if (ids.has(t.id) || !nets.has(t.net)) continue;
    const me = near.find((i) => i.kind === 'track' && i.id === t.id)!;
    const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
    const cuts: { s: number; kind: Kind }[] = [{ s: 0, kind: 'plain' }, { s: 1, kind: 'plain' }];
    const cut = (s: number, kind: Kind): void => {
      // Close to an end is at the end.
      const at = s * len <= Math.max(0.01, t.width / 2) ? 0 : (1 - s) * len <= Math.max(0.01, t.width / 2) ? 1 : s;
      cuts.push({ s: at, kind });
    };
    for (const o of near) {
      if (o === me || !touching(me, o)) continue;
      const kind: Kind = isMoving.has(o.key) ? 'attached' : 'anchored';
      if (o.kind !== 'track') {
        const ends = [primContains(o.prim, t.x1, t.y1, TOUCH), primContains(o.prim, t.x2, t.y2, TOUCH)];
        if (ends[0]) cuts.push({ s: 0, kind });
        if (ends[1]) cuts.push({ s: 1, kind });
        if (!ends[0] && !ends[1]) cut(closestOnSeg(o.x, o.y, t.x1, t.y1, t.x2, t.y2).t, kind);
        continue;
      }
      const [ox1, oy1, ox2, oy2] = o.prim.pts, moves = kind === 'attached';
      let joined = false;
      for (const [s, x, y] of [[0, t.x1, t.y1], [1, t.x2, t.y2]] as const) {
        // End to end: an ordinary corner, unless a third track comes in (counted below).
        const corner = ptKey(x, y) === ptKey(ox1, oy1) || ptKey(x, y) === ptKey(ox2, oy2);
        if (!corner && !primContains(o.prim, x, y, t.width / 2 + TOUCH)) continue;
        joined = true;
        if (moves ? !held(t, x, y) : !corner && !brushes(t, x, y, ox1, oy1, ox2, oy2)) cuts.push({ s, kind });
      }
      for (const [x, y] of [[ox1, oy1], [ox2, oy2]]) {
        if (ptKey(x, y) === ptKey(t.x1, t.y1) || ptKey(x, y) === ptKey(t.x2, t.y2) || !primContains(me.prim, x, y, o.prim.r + TOUCH)) continue;
        // A moving track that ends on this one lets go of it; its own end is joined up again below.
        if (!moves && !brushes(t, x, y, t.x1, t.y1, t.x2, t.y2)) cut(closestOnSeg(x, y, t.x1, t.y1, t.x2, t.y2).t, kind);
        joined = true;
      }
      if (!joined && !moves) {
        const p = lineIntersection(t.x1, t.y1, t.x2, t.y2, ox1, oy1, ox2, oy2) ?? { x: (ox1 + ox2) / 2, y: (oy1 + oy2) / 2 };
        cut(closestOnSeg(p.x, p.y, t.x1, t.y1, t.x2, t.y2).t, kind);
      }
    }
    cuts.sort((a, b) => a.s - b.s);
    const stops: { s: number; kind: Kind }[] = [];
    for (const c of cuts) {
      const last = stops[stops.length - 1];
      if (last && (c.s - last.s) * len < 0.01 && c.s !== 1) {
        if (rank[c.kind] > rank[last.kind]) last.kind = c.kind;
      } else if (last && last.s === c.s) {
        if (rank[c.kind] > rank[last.kind]) last.kind = c.kind;
      } else stops.push({ ...c });
    }
    const at = (s: number): Vec => (s === 0 ? { x: t.x1, y: t.y1 } : s === 1 ? { x: t.x2, y: t.y2 } : { x: t.x1 + (t.x2 - t.x1) * s, y: t.y1 + (t.y2 - t.y1) * s });
    for (let i = 0; i < stops.length; i++) {
      const p = at(stops[i].s);
      note(nodeKey(t, p.x, p.y), stops[i].kind);
      if (!i) continue;
      const q = at(stops[i - 1].s);
      pieces.push({ from: t, a: nodeKey(t, q.x, q.y), b: nodeKey(t, p.x, p.y), pa: q, pb: p });
    }
  }
  const atNode = new Map<string, Piece[]>();
  for (const p of pieces) for (const k of [p.a, p.b]) atNode.set(k, [...(atNode.get(k) ?? []), p]);
  const stops = (k: string): boolean => kinds.get(k) === 'anchored' || (atNode.get(k)?.length ?? 0) !== 2;

  // Follow each track from the moving end to where it is held.
  const chains: Chain[] = [];
  for (const [key, kind] of kinds) {
    if (kind !== 'attached') continue;
    for (const first of atNode.get(key) ?? []) {
      if (first.used) continue;
      const forward = first.a === key;
      const c: Chain = { net: first.from.net, layer: first.from.layer, pts: [forward ? first.pa : first.pb], widths: [], pieces: [], rigid: false, length: 0 };
      let at = key, p: Piece | undefined = first;
      while (p) {
        p.used = true;
        const fwd: boolean = p.a === at;
        c.pts.push(fwd ? p.pb : p.pa);
        c.widths.push(p.from.width);
        c.pieces.push(p);
        at = fwd ? p.b : p.a;
        if (kinds.get(at) === 'attached') {
          c.rigid = true;
          break;
        }
        if (stops(at)) break;
        p = atNode.get(at)!.find((q) => !q.used);
      }
      c.length = lengthOf(c.pts);
      const end = c.pts[c.pts.length - 1];
      if (!c.rigid && (atNode.get(at)?.length ?? 0) === 1) {
        // A via that nothing else uses is there for this connection alone.
        const via = items.find((i) => i.kind === 'via' && i.net === c.net && !isMoving.has(i.key) && primContains(i.prim, end.x, end.y, TOUCH));
        const own = new Set(c.pieces.map((k) => k.from.id));
        if (via && !near.some((i) => i !== via && !isMoving.has(i.key) && !own.has(i.id) && touching(i, via))) c.via = board.vias.find((v) => v.id === via.id);
      }
      chains.push(c);
    }
  }
  // The end of a moving track that lies on something resting is joined to it by new pieces.
  const resting = near.filter((i) => !isMoving.has(i.key));
  for (const t of board.tracks) {
    if (!ids.has(t.id) || !t.net) continue;
    for (const [x, y] of [[t.x1, t.y1], [t.x2, t.y2]]) {
      const tip = { net: t.net, layers: [t.layer], prim: { pts: [x, y], r: 0 }, bbox: { x1: x, y1: y, x2: x, y2: y } } as unknown as CopperItem;
      if (kinds.get(nodeKey(t, x, y)) === 'attached' || pull.some((i) => i.id !== t.id && i.kind !== 'track' && touching(tip, i))) continue;
      if (resting.some((i) => touching(tip, i))) chains.push({ net: t.net, layer: t.layer, pts: [{ x, y }, { x, y }], widths: [t.width], pieces: [], rigid: false, length: 0 });
    }
  }
  chains.sort((a, b) => Number(b.rigid) - Number(a.rigid) || a.length - b.length);

  const changed = new Set(chains.flatMap((c) => c.pieces.map((p) => p.from.id)));
  const going = new Set(chains.flatMap((c) => (c.via ? [c.via.id] : [])));
  const firstRoom = roomOn(before, SLACK);
  const wasClean = new Map<Chain, boolean>(chains.map((c) => [c, c.pts.slice(1).every((p, i) => firstRoom(trackPrim({ x1: c.pts[i].x, y1: c.pts[i].y, x2: p.x, y2: p.y, width: c.widths[i] }), c.net, [c.layer], items))]));

  return (moved, m) => {
    const map = mapOf(m);
    const still = 'dx' in m ? !m.dx && !m.dy : m.deg % 360 === 0;
    if (still || !chains.length && !carried.length) return { tracks: moved.board.tracks, vias: moved.board.vias };
    const tracks = moved.board.tracks.filter((t) => !changed.has(t.id));
    const staying = moved.board.vias.filter((v) => !going.has(v.id) && !carriedIds.has(v.id));
    const vias = [...staying];
    for (const v of carried) {
      const there = { ...v, ...map(v.x, v.y) };
      // Beside another via of its net it is one too many, unless a track needs it.
      const spare = staying.some((o) => o.net === v.net && Math.hypot(o.x - there.x, o.y - there.y) < (o.drill + v.drill) / 2 + board.rules.minHoleGap)
        && !chains.some((c) => c.pts.some((p) => samePt(p.x, p.y, v.x, v.y, v.dia / 2)));
      if (!spare) vias.push(there);
    }
    // What is left of tracks that are only partly laid again stays as it is.
    const rest = leftovers(pieces.filter((p) => changed.has(p.from.id) && !p.used));
    tracks.push(...rest);

    const bare: Project = { ...moved, board: { ...moved.board, tracks, vias } };
    const fits = roomOn(bare, SLACK);
    const around = copperItems(bare);
    const holes = boardHoles(bare);
    const rules = board.rules;
    /** Names in use. A track that is laid again keeps its name where it can. */
    const taken = new Set(rest.map((t) => t.id));
    const segment = (c: Chain, a: Vec, b: Vec, width: number): Prim => trackPrim({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, width });
    const clean = (c: Chain, w: Way): boolean => w.pts.slice(1).every((p, i) => fits(segment(c, w.pts[i], p, w.widths[i]), c.net, [c.layer], around));
    const lay = (c: Chain, w: Way): void => {
      const names = [...new Set(c.pieces.map((p) => p.from.id))].filter((id) => !taken.has(id));
      w.pts.slice(1).forEach((p, i) => {
        const a = w.pts[i];
        if (samePt(a.x, a.y, p.x, p.y, 1e-4)) return;
        const id = names.shift() ?? uid('t');
        taken.add(id);
        const t: Track = { id, net: c.net, layer: c.layer, width: w.widths[i], x1: a.x, y1: a.y, x2: p.x, y2: p.y };
        tracks.push(t);
        const prim = trackPrim(t);
        around.push({ kind: 'track', id, key: id, net: t.net, layers: [t.layer], prim, bbox: primBBox(prim), x: (t.x1 + t.x2) / 2, y: (t.y1 + t.y2) / 2, label: '' });
      });
    };
    const layVia = (v: Via): void => {
      vias.push(v);
      const prim = viaPrim(v);
      around.push({ kind: 'via', id: v.id, key: v.id, net: v.net, layers: all, prim, bbox: primBBox(prim), x: v.x, y: v.y, label: 'via', drill: v.drill });
      const hole: Prim = { pts: [v.x, v.y], r: v.drill / 2 };
      holes.push({ prim: hole, bbox: primBBox(hole), plated: true, id: v.id, label: 'via' });
    };
    const drillable = (v: Via): boolean => holes.every((h) => primGap(h.prim, { pts: [v.x, v.y], r: v.drill / 2 }) >= rules.minHoleGap - SLACK);
    /** May the via that belongs to this connection stand here? */
    const viaFits = (v: Via, was: Via): boolean => {
      const hole: Prim = { pts: [v.x, v.y], r: v.drill / 2 };
      return fits(viaPrim(v), v.net, all, around)
        && drillable(v)
        && !around.some((i) => i.kind === 'pad' && i.layers.length === 1 && !ids.has(i.id) && primGap(i.prim, hole) < 0)
        // It has to arrive in the same pour as before.
        && board.zones.every((z) => z.net !== v.net || !pointInPoly(was.x, was.y, z.pts) || pointInPoly(v.x, v.y, z.pts));
    };

    /** After a small move the old track may still touch the pad, and then it can simply stay: following must not cost a connection. */
    const stillJoined = (c: Chain): boolean => {
      if (c.rigid || !clean(c, { pts: c.pts, widths: c.widths, cost: 0 })) return false;
      const pads = around.filter((i) => i.net === c.net && ids.has(i.id) && i.layers.includes(c.layer));
      return c.pts.slice(1).some((p, i) => pads.some((q) => primGap(q.prim, segment(c, c.pts[i], p, c.widths[i])) <= TOUCH));
    };

    // Whatever travels as it is comes first, so that the others go round it.
    const left: Chain[] = [];
    for (const c of chains) {
      const whole: Way = { pts: c.pts.map((p) => map(p.x, p.y)), widths: c.widths, cost: 0 };
      if (c.rigid) {
        if (clean(c, whole) || !wasClean.get(c)) lay(c, whole);
        else left.push(c);
        continue;
      }
      if (c.via) {
        const v = { ...c.via, ...map(c.via.x, c.via.y) };
        if (viaFits(v, c.via) && clean(c, whole)) {
          layVia(v);
          lay(c, whole);
          continue;
        }
      }
      left.push(c);
    }
    for (const c of left) {
      // Another via of the part has come to stand right beside this one, and serves as well.
      if (c.via && !drillable(c.via)) continue;
      const ways = waysFor(c, map);
      const way = ways.find((w) => clean(c, w)) ?? (stillJoined(c) ? { pts: c.pts, widths: c.widths, cost: 0 } : wasClean.get(c) ? undefined : ways[0]);
      if (!way) continue; // Left open; a via that served only this goes with it.
      if (c.via) layVia(c.via);
      lay(c, way);
    }
    return { tracks, vias };
  };
}

interface Way {
  pts: Vec[];
  widths: number[];
  cost: number;
}

/** Ways to join the moved end of a connection to its fixed end, best first. */
function waysFor(c: Chain, map: (x: number, y: number) => Vec): Way[] {
  const out: Way[] = [];
  const n = c.pts.length - 1;
  // Where the far part of the connection is: it stays, unless both ends of it are moving.
  const rest = c.rigid ? c.pts.map((p) => map(p.x, p.y)) : c.pts;
  const long = c.pts.slice(1).map((p, i) => Math.hypot(p.x - c.pts[i].x, p.y - c.pts[i].y));
  const add = (pts: Vec[], widths: number[], extra = 0): void => {
    const p: Vec[] = [pts[0]], w: number[] = [];
    for (let i = 1; i < pts.length; i++) {
      if (samePt(pts[i].x, pts[i].y, p[p.length - 1].x, p[p.length - 1].y, 1e-4)) continue;
      p.push(pts[i]);
      w.push(widths[i - 1]);
    }
    let cost = lengthOf(p) + extra;
    for (let i = 1; i + 1 < p.length; i++) {
      const ax = p[i].x - p[i - 1].x, ay = p[i].y - p[i - 1].y, bx = p[i + 1].x - p[i].x, by = p[i + 1].y - p[i].y;
      const cos = (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by));
      // Doubling back is worst, then sharp corners, then square ones.
      cost += cos > 0.999 ? 0 : cos > 0.6 ? 0.2 : cos > -0.01 ? 0.6 : cos > -0.8 ? 3 : 8;
    }
    out.push({ pts: p, widths: w, cost });
  };
  for (let j = 0; j < Math.min(n, 4); j++) {
    const head = c.pts.slice(0, j + 1).map((p) => map(p.x, p.y));
    const q = head[j];
    // The next piece keeps its direction, and the one after it gets longer or shorter.
    if (j + 2 <= n) {
      const d = map(c.pts[j + 1].x, c.pts[j + 1].y), e = rest[j + 1], f = rest[j + 2];
      const x = lineIntersection(q.x, q.y, d.x, d.y, e.x, e.y, f.x, f.y);
      if (x && (x.x - q.x) * (d.x - q.x) + (x.y - q.y) * (d.y - q.y) > 0 && (x.x - f.x) * (e.x - f.x) + (x.y - f.y) * (e.y - f.y) > 0 && Math.hypot(x.x - f.x, x.y - f.y) < 60) {
        add([...head, { x: r4(x.x), y: r4(x.y) }, f, ...rest.slice(j + 3)], c.widths);
      }
    }
    for (let k = j + 1; k <= Math.min(n, j + REACH) || k === n; k = k < n && k >= j + REACH ? n : k + 1) {
      const r = rest[k];
      const dx = r.x - q.x, dy = r.y - q.y, d = Math.min(Math.abs(dx), Math.abs(dy));
      const diag = { x: Math.sign(dx) * d, y: Math.sign(dy) * d };
      const bends = [{ x: r4(q.x + diag.x), y: r4(q.y + diag.y) }, { x: r4(r.x - diag.x), y: r4(r.y - diag.y) }];
      const used = c.widths.slice(j, k);
      const wide = Math.max(...used), slim = Math.min(...used);
      // A track may have its shape for a reason, so what is given up of it counts.
      const lost = 0.5 * long.slice(j, k).reduce((s, v) => s + v, 0);
      for (const width of new Set([wide, slim])) {
        for (const b of bends) add([...head, b, r, ...rest.slice(k + 1)], [...c.widths.slice(0, j), width, width, ...c.widths.slice(k)], lost + (width < wide ? 0.5 + 0.2 * Math.hypot(dx, dy) : 0));
      }
    }
  }
  return out.sort((a, b) => a.cost - b.cost).slice(0, TRIES);
}

/** Put the parts of tracks that stay back together. */
function leftovers(pieces: Piece[]): Track[] {
  const out: Track[] = [];
  const named = new Set<string>();
  let last: Piece | null = null;
  for (const p of pieces) {
    const t = out[out.length - 1];
    if (last && last.from === p.from && last.b === p.a) Object.assign(t, { x2: p.pb.x, y2: p.pb.y });
    else {
      out.push({ ...p.from, id: named.has(p.from.id) ? uid('t') : p.from.id, x1: p.pa.x, y1: p.pa.y, x2: p.pb.x, y2: p.pb.y });
      named.add(p.from.id);
    }
    last = p;
  }
  return out;
}

/** The board with these objects moved. Locked parts stay; pours and their corners move with the rest. */
export function moveItems(p: Project, ids: ReadonlySet<string>, m: Move): Project {
  const map = mapOf(m);
  const turn = 'deg' in m ? m.deg : 0;
  return produce(p, (d) => {
    for (const c of d.board.components) {
      if (!ids.has(c.id) || c.locked) continue;
      Object.assign(c, map(c.x, c.y));
      if (turn) c.rot = (((c.rot + turn) % 360) + 360) % 360;
    }
    for (const t of d.board.tracks) {
      if (!ids.has(t.id)) continue;
      const a = map(t.x1, t.y1), b = map(t.x2, t.y2);
      Object.assign(t, { x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    }
    for (const v of d.board.vias) if (ids.has(v.id)) Object.assign(v, map(v.x, v.y));
    for (const z of d.board.zones) {
      if (!ids.has(z.id)) continue;
      for (let i = 0; i < z.pts.length; i += 2) {
        const q = map(z.pts[i], z.pts[i + 1]);
        z.pts[i] = q.x;
        z.pts[i + 1] = q.y;
      }
    }
  });
}

/** Objects of a selection that a move really takes along. */
export const movable = (p: Project, ids: Iterable<string>): Set<string> => {
  const locked = new Set(p.board.components.filter((c) => c.locked).map((c) => c.id));
  return new Set([...ids].filter((id) => !locked.has(id)));
};

/** Move objects, their tracks following, as one edit of the board. */
export function moveWithTracks(p: Project, ids: Iterable<string>, m: Move): Project {
  const set = movable(p, ids);
  const moved = moveItems(p, set, m);
  return { ...moved, board: { ...moved.board, ...prepareFollow(p, set)(moved, m) } };
}

/** The move that takes a part from where it is to another place and angle. */
export function moveOfPart(c: BoardComponent, to: { x: number; y: number; rot: number }): Move {
  const deg = (((to.rot - c.rot) % 360) + 360) % 360;
  if (!deg) return { dx: to.x - c.x, dy: to.y - c.y };
  // A turn and a shift at once are a turn about another point.
  const o = fpToWorld({ ...c, ...to }, worldToFp(c, 0, 0).x, worldToFp(c, 0, 0).y); // where the origin of the board ends up
  const a = (deg * Math.PI) / 180, k = 1 / (2 * (1 - Math.cos(a)));
  const cos = Math.cos(a), sin = Math.sin(a);
  // Solve p = R p + o for the point that stays.
  return { px: k * ((1 - cos) * o.x + sin * o.y), py: k * (-sin * o.x + (1 - cos) * o.y), deg };
}
